import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';

import { inboxProperties, messageProperties, resourceProperty } from './descriptions';
import {
	addressesOf,
	automaticIdempotencyKey,
	bluepingApiRequest,
	bluepingApiResponse,
	inboxIdOf,
	isObject,
	listOf,
	MAX_RECIPIENTS,
	PAGE_MOST,
	searchInboxes,
	simplifyMessage,
	textOf,
	WAIT_MOST_SECONDS,
	WAIT_PER_CALL_SECONDS,
} from './GenericFunctions';

// Programmatic rather than declarative: a send derives its own Idempotency-Key from the run, reads
// binary fields into attachments, the code wait runs in calls of 60 seconds, and every refusal is
// rewritten from Blueping's error body. The same code paths are then testable without an n8n instance.
export class Blueping implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Blueping',
		name: 'blueping',
		icon: { light: 'file:../../icons/blueping.svg', dark: 'file:../../icons/blueping.dark.svg' },
		group: ['output'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Give an agent its own email inbox: create inboxes, send and reply, wait for verification codes and read mail with Blueping',
		defaults: {
			name: 'Blueping',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'bluepingApi',
				required: true,
			},
		],
		properties: [resourceProperty, ...inboxProperties, ...messageProperties],
	};

	methods = {
		listSearch: {
			searchInboxes,
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				const results = await run.call(this, resource, operation, i);
				for (const json of results) {
					returnData.push({ json, pairedItem: { item: i } });
				}
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
					continue;
				}
				// API refusals are already NodeApiErrors that carry the item; this hands them back as they are.
				if (error instanceof NodeApiError) {
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject, { itemIndex: i });
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}

		return [returnData];
	}
}

async function run(
	this: IExecuteFunctions,
	resource: string,
	operation: string,
	i: number,
): Promise<IDataObject[]> {
	if (resource === 'inbox') {
		if (operation === 'create') return [await createInbox.call(this, i)];
		if (operation === 'getAll') return await getInboxes.call(this, i);
	}
	if (resource === 'message') {
		if (operation === 'send') return [await send.call(this, i)];
		if (operation === 'reply') return [await reply.call(this, i)];
		if (operation === 'get') return [await getMessage.call(this, i)];
		if (operation === 'getAll') return await getMessages.call(this, i);
		if (operation === 'waitForCode') return [await waitForCode.call(this, i)];
	}
	throw new NodeOperationError(
		this.getNode(),
		`The operation "${operation}" isn't known for "${resource}"`,
		{ itemIndex: i },
	);
}

const inboxOf = async function (this: IExecuteFunctions, i: number): Promise<string> {
	return await inboxIdOf.call(this, this.getNodeParameter('inboxId', i, '', { extractValue: true }), i);
};

async function createInbox(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const username = textOf(this.getNodeParameter('username', i, ''));
	const fields = this.getNodeParameter('additionalFields', i, {}) as IDataObject;
	const body: IDataObject = {};
	if (username) body.username = username.toLowerCase();
	const displayName = textOf(fields.displayName);
	if (displayName) body.display_name = displayName;
	const clientId = textOf(fields.clientId);
	if (clientId) body.client_id = clientId;
	return await bluepingApiRequest.call(this, { method: 'POST', path: '/v1/inboxes', body, itemIndex: i });
}

async function getInboxes(this: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
	const search = textOf(filters.search);
	const inboxes = listOf(
		await bluepingApiRequest.call(this, {
			method: 'GET',
			path: '/v1/inboxes',
			qs: search ? { q: search } : undefined,
			itemIndex: i,
		}),
	);
	if (this.getNodeParameter('returnAll', i, false) as boolean) return inboxes;
	return inboxes.slice(0, this.getNodeParameter('limit', i, 50) as number);
}

// The files of the input item's binary fields, as the API takes them: base64 with a name and a type.
async function attachmentsOf(
	this: IExecuteFunctions,
	i: number,
	names: unknown,
): Promise<IDataObject[] | undefined> {
	const fields = String(names ?? '')
		.split(',')
		.map((name) => name.trim())
		.filter(Boolean);
	if (!fields.length) return undefined;
	const files: IDataObject[] = [];
	for (const field of fields) {
		const binary = this.helpers.assertBinaryData(i, field);
		const buffer = await this.helpers.getBinaryDataBuffer(i, field);
		files.push({
			filename: binary.fileName ?? field,
			content_type: binary.mimeType || 'application/octet-stream',
			content_base64: buffer.toString('base64'),
		});
	}
	return files;
}

// The body parts a send and a reply share, with the key that makes a retry return the first answer.
async function outgoing(
	this: IExecuteFunctions,
	i: number,
	body: IDataObject,
	options: IDataObject,
): Promise<{ body: IDataObject; headers?: IDataObject }> {
	const text = String(this.getNodeParameter('text', i, '') ?? '');
	const html = String(options.html ?? '');
	if (text.trim()) body.text = text;
	if (html.trim()) body.html = html;
	if (!body.text && !body.html) {
		throw new NodeOperationError(this.getNode(), "Add a 'Text', an 'HTML' option, or both", {
			itemIndex: i,
		});
	}
	const attachments = await attachmentsOf.call(this, i, options.attachments);
	if (attachments) body.attachments = attachments;
	if (options.ifLimited === 'refuse') body.if_limited = 'refuse';
	const chosenKey = textOf(options.idempotencyKey);
	// The key is made from the message without its files, which can be large: their names stand in for them.
	const seed = { ...body, attachments: attachments?.map((file) => [file.filename, String(file.content_base64).length]) };
	const key = chosenKey ?? automaticIdempotencyKey.call(this, i, seed);
	return { body, headers: key ? { 'Idempotency-Key': key } : undefined };
}

async function send(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const inboxId = await inboxOf.call(this, i);
	const options = this.getNodeParameter('sendOptions', i, {}) as IDataObject;
	const to = addressesOf(this.getNodeParameter('to', i, ''));
	const cc = addressesOf(options.cc);
	const bcc = addressesOf(options.bcc);
	if (!to.length) {
		throw new NodeOperationError(this.getNode(), "'To' is empty. Enter an address such as ana@example.com.", {
			itemIndex: i,
		});
	}
	if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) {
		throw new NodeOperationError(
			this.getNode(),
			`An email goes to ${MAX_RECIPIENTS} addresses at most, 'To', 'CC' and 'BCC' together, and this item has ${to.length + cc.length + bcc.length}. Send it in several emails.`,
			{ itemIndex: i },
		);
	}
	const subject = String(this.getNodeParameter('subject', i, '') ?? '').trim();
	if (!subject) {
		throw new NodeOperationError(this.getNode(), "'Subject' is empty. A new email needs one.", {
			itemIndex: i,
		});
	}
	const body: IDataObject = { to: to.length === 1 ? to[0] : to, subject };
	if (cc.length) body.cc = cc;
	if (bcc.length) body.bcc = bcc;
	const request = await outgoing.call(this, i, body, options);
	return await bluepingApiRequest.call(this, {
		method: 'POST',
		path: `/v1/inboxes/${encodeURIComponent(inboxId)}/messages`,
		...request,
		itemIndex: i,
	});
}

const messageIdOf = function (this: IExecuteFunctions, i: number): string {
	const messageId = textOf(this.getNodeParameter('messageId', i, ''));
	if (!messageId) {
		throw new NodeOperationError(
			this.getNode(),
			"'Message ID' is empty. Use the ID of an email, such as the one the Blueping Trigger gives (em_...).",
			{ itemIndex: i },
		);
	}
	return messageId;
};

async function reply(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const messageId = messageIdOf.call(this, i);
	const options = this.getNodeParameter('replyOptions', i, {}) as IDataObject;
	const body: IDataObject = {};
	if (options.replyAll === true) body.reply_all = true;
	const request = await outgoing.call(this, i, body, options);
	return await bluepingApiRequest.call(this, {
		method: 'POST',
		path: `/v1/messages/${encodeURIComponent(messageId)}/reply`,
		...request,
		itemIndex: i,
	});
}

async function getMessage(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const message = await bluepingApiRequest.call(this, {
		method: 'GET',
		path: `/v1/messages/${encodeURIComponent(messageIdOf.call(this, i))}`,
		itemIndex: i,
	});
	return (this.getNodeParameter('simplify', i, true) as boolean) ? simplifyMessage(message) : message;
}

async function getMessages(this: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const inboxId = await inboxOf.call(this, i);
	const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
	const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
	const limit = returnAll ? Infinity : (this.getNodeParameter('limit', i, 50) as number);
	const qs: IDataObject = {};
	const search = textOf(filters.search);
	const threadId = textOf(filters.threadId);
	let since = textOf(filters.since);
	if (search) qs.q = search;
	if (threadId) qs.thread_id = threadId;
	if (filters.includeHeld === true) qs.include = 'held';

	// Newest first page by page with cursor, or, with since, oldest first page by page with next_since.
	const found: IDataObject[] = [];
	let cursor: string | undefined;
	while (found.length < limit) {
		const page = await bluepingApiRequest.call(this, {
			method: 'GET',
			path: `/v1/inboxes/${encodeURIComponent(inboxId)}/messages`,
			qs: {
				...qs,
				limit: Math.min(PAGE_MOST, limit - found.length),
				...(since ? { since } : {}),
				...(cursor ? { cursor } : {}),
			},
			itemIndex: i,
		});
		const data = listOf(page);
		found.push(...data);
		if (since) {
			const next = textOf(page.next_since);
			if (!data.length || !next || next === since) break;
			since = next;
		} else {
			cursor = textOf(page.next_cursor);
			if (!cursor || !data.length) break;
		}
	}
	const messages = found.slice(0, limit);
	return (this.getNodeParameter('simplify', i, true) as boolean) ? messages.map(simplifyMessage) : messages;
}

/**
 * The code or sign-in link of the newest email that carries one. It waits in calls of 60 seconds at
 * most, the API's longest, up to the time asked. When nothing came in time, the item says so with
 * found false and Blueping's words, so a workflow can branch on it instead of stopping.
 */
async function waitForCode(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const inboxId = await inboxOf.call(this, i);
	const options = this.getNodeParameter('codeOptions', i, {}) as IDataObject;
	const asked = Number(this.getNodeParameter('waitSeconds', i, WAIT_PER_CALL_SECONDS));
	const total = Math.min(Math.max(Number.isFinite(asked) ? Math.floor(asked) : 0, 0), WAIT_MOST_SECONDS);
	const qs: IDataObject = {};
	const from = textOf(options.from);
	const since = textOf(options.since);
	if (from) qs.from = from;
	// Without since, each call looks back 10 minutes, so calls one after the other miss nothing.
	if (since) qs.since = since;
	const until = Date.now() + total * 1000;
	for (;;) {
		const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
		const answer = await bluepingApiResponse.call(this, {
			method: 'GET',
			path: `/v1/inboxes/${encodeURIComponent(inboxId)}/code`,
			qs: { ...qs, wait: Math.min(left, WAIT_PER_CALL_SECONDS) },
			itemIndex: i,
		});
		if (!answer.error) return { found: true, ...answer.body };
		const detail = isObject(answer.body.error) ? answer.body.error : {};
		const code = textOf(detail.code);
		if (code === 'code_held') {
			return {
				found: false,
				reason: 'code_held',
				message: detail.message,
				next_action: detail.next_action,
				message_id: detail.message_id,
			};
		}
		if (code !== 'no_code_yet') throw answer.error;
		if (Date.now() >= until) {
			return { found: false, reason: 'no_code_yet', message: detail.message, next_action: detail.next_action };
		}
		// The server answered before the time ran out: give it a moment before the next call.
		await sleep(1000);
	}
}
