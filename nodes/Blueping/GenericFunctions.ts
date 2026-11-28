import { createHash } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IN8nHttpFullResponse,
	INodeListSearchResult,
	INodePropertyOptions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

export const CREDENTIAL_NAME = 'bluepingApi';
export const DEFAULT_BASE_URL = 'https://blueping.dev';
// GET .../code and GET .../messages take wait=0 to 60 seconds in one call.
export const WAIT_PER_CALL_SECONDS = 60;
// The longest the Wait for Code operation waits, in calls of 60 seconds at most. A code that landed up to
// 10 minutes before the first call still counts, so the calls of one wait cover every moment of it.
export const WAIT_MOST_SECONDS = 300;
// A page of GET /v1/inboxes/{id}/messages holds 100 messages at most.
export const PAGE_MOST = 100;
// What the API takes in to, cc and bcc together.
export const MAX_RECIPIENTS = 10;

export type BluepingContext = IExecuteFunctions | IHookFunctions | ILoadOptionsFunctions;

export interface BluepingRequest {
	method: IHttpRequestMethods;
	// The path under the base URL, such as /v1/inboxes.
	path: string;
	body?: IDataObject;
	qs?: IDataObject;
	headers?: IDataObject;
	// Set on item operations, so a refusal points at the item that caused it.
	itemIndex?: number;
}

type Failure = NonNullable<ConstructorParameters<typeof NodeApiError>[2]>['failure'];

export const isObject = (value: unknown): value is IDataObject =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

// The records of a list answer ({ data: [...] }), skipping anything that is not an object.
export const listOf = (page: IDataObject): IDataObject[] =>
	Array.isArray(page.data) ? page.data.filter(isObject) : [];

export const textOf = (value: unknown): string | undefined =>
	typeof value === 'string' && value.trim() ? value.trim() : undefined;

function headerOf(headers: IDataObject | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	const key = Object.keys(headers).find((header) => header.toLowerCase() === name);
	const value = key === undefined ? undefined : headers[key];
	return Array.isArray(value) ? textOf(value[0]) : textOf(value);
}

// The credential's base URL without trailing slashes, so every path joins the same way.
async function baseUrlOf(this: BluepingContext): Promise<string> {
	const credentials = await this.getCredentials(CREDENTIAL_NAME);
	return (textOf(credentials.baseUrl) ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
}

/**
 * Calls the Blueping API with the node's credential and returns the JSON body ({} when there is none).
 * The status is read here instead of by the HTTP helper, so a refusal reaches the user in Blueping's
 * own words: what happened, and what to do next.
 */
export async function bluepingApiRequest(
	this: BluepingContext,
	request: BluepingRequest,
): Promise<IDataObject> {
	const response = await rawRequest.call(this, request);
	if (response.statusCode >= 200 && response.statusCode < 300) {
		return isObject(response.body) ? response.body : {};
	}
	throw refusal(this, response, request.itemIndex);
}

/** The same call, answering the status and the body of a refusal instead of throwing it. */
export async function bluepingApiResponse(
	this: BluepingContext,
	request: BluepingRequest,
): Promise<{ statusCode: number; body: IDataObject; error?: NodeApiError }> {
	const response = await rawRequest.call(this, request);
	const body = isObject(response.body) ? response.body : {};
	if (response.statusCode >= 200 && response.statusCode < 300) return { statusCode: response.statusCode, body };
	return { statusCode: response.statusCode, body, error: refusal(this, response, request.itemIndex) };
}

async function rawRequest(this: BluepingContext, request: BluepingRequest): Promise<IN8nHttpFullResponse> {
	const options: IHttpRequestOptions = {
		method: request.method,
		url: `${await baseUrlOf.call(this)}${request.path}`,
		headers: { Accept: 'application/json', ...request.headers },
		json: true,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
	};
	if (request.body !== undefined) options.body = request.body;
	if (request.qs !== undefined) options.qs = request.qs;
	return (await this.helpers.httpRequestWithAuthentication.call(
		this,
		CREDENTIAL_NAME,
		options,
	)) as IN8nHttpFullResponse;
}

// Blueping refusals read { error: { code, message, next_action, docs_url } }. The message says what
// happened, next_action what to do now, the code is stable, and the docs link explains it.
function refusal(
	context: BluepingContext,
	response: IN8nHttpFullResponse,
	itemIndex?: number,
): NodeApiError {
	const body = isObject(response.body) ? response.body : {};
	const detail = isObject(body.error) ? body.error : {};
	const code = textOf(detail.code);
	const next = textOf(detail.next_action);
	const docs = textOf(detail.docs_url);
	const requestId = headerOf(response.headers, 'blueping-request-id');
	const description = [
		next ? `Next: ${next}` : '',
		code ? `Code: ${code}` : '',
		docs ? `More about it: ${docs}` : '',
		requestId ? `Request ID: ${requestId}` : '',
	]
		.filter(Boolean)
		.join('\n');
	return new NodeApiError(context.getNode(), body as JsonObject, {
		message: textOf(detail.message) ?? `Blueping answered with HTTP ${response.statusCode}`,
		description: description || undefined,
		httpCode: String(response.statusCode),
		itemIndex,
		failure: failureOf(response.statusCode, code, detail, response.headers),
	});
}

// The limits a send meets only with "When a Limit Is Met" set to Refuse: each one passes with time.
const QUOTA_CODES = new Set([
	'daily_limit_reached',
	'monthly_limit_reached',
	'new_recipient_limit',
	'free_pool_full',
	'queue_full',
]);

// Why it failed, in the terms n8n uses to decide whether waiting helps.
function failureOf(
	status: number,
	code: string | undefined,
	detail: IDataObject,
	headers: IDataObject | undefined,
): Failure {
	const seconds = Number(detail.retry_after ?? headerOf(headers, 'retry-after'));
	const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
	if (status === 401) return { cause: 'credential-invalid' };
	if (code && QUOTA_CODES.has(code)) return { cause: 'quota-exhausted', ...(retryAfterMs ? { retryAfterMs } : {}) };
	if (code === 'rate_limited') return { cause: 'rate-limited', ...(retryAfterMs ? { retryAfterMs } : {}) };
	if (code === 'platform_busy' || status === 500 || status === 503) {
		return { cause: 'temporarily-unavailable', ...(retryAfterMs ? { retryAfterMs } : {}) };
	}
	if (code === 'inbox_not_found' || code === 'inbox_deleted') return { cause: 'configuration-invalid' };
	return undefined;
}

export const isNotFound = (error: unknown): boolean =>
	error instanceof NodeApiError && error.httpCode === '404';

const ADDRESS = /^[^@\s<>]+@[^@\s<>]+$/;

/**
 * The inbox ID for a value the user gave: an ID (inb_...) as it is, or an address
 * (username@blueping.dev), looked up among the agent's inboxes.
 */
export async function inboxIdOf(
	this: IExecuteFunctions | IHookFunctions,
	value: unknown,
	itemIndex?: number,
): Promise<string> {
	const given = textOf(value);
	if (!given) {
		throw new NodeOperationError(
			this.getNode(),
			"'Inbox' is empty. Pick an inbox from the list, or enter its ID or its address.",
			{ itemIndex },
		);
	}
	if (!ADDRESS.test(given)) return given;
	const address = given.toLowerCase();
	const inboxes = listOf(
		await bluepingApiRequest.call(this, {
			method: 'GET',
			path: '/v1/inboxes',
			qs: { q: address.split('@')[0] },
			itemIndex,
		}),
	);
	const inbox = inboxes.find((candidate) => String(candidate.address).toLowerCase() === address);
	if (!inbox || typeof inbox.id !== 'string') {
		throw new NodeOperationError(
			this.getNode(),
			`No inbox of this agent has the address ${given}. Pick one from the 'Inbox' list, or create it with the Inbox resource first.`,
			{ itemIndex },
		);
	}
	return inbox.id;
}

const inboxName = (inbox: IDataObject): string => {
	const address = textOf(inbox.address) ?? String(inbox.id);
	const name = textOf(inbox.display_name);
	return name ? `${address} (${name})` : address;
};

// Inboxes for the "From List" picker, matched on address, display name or ID.
export async function searchInboxes(
	this: ILoadOptionsFunctions,
	filter?: string,
): Promise<INodeListSearchResult> {
	const inboxes = listOf(await bluepingApiRequest.call(this, { method: 'GET', path: '/v1/inboxes' }));
	const needle = (filter ?? '').trim().toLowerCase();
	const results = inboxes
		.filter((inbox) => typeof inbox.id === 'string')
		.filter(
			(inbox) =>
				!needle ||
				[inbox.address, inbox.display_name, inbox.id].some(
					(value) => typeof value === 'string' && value.toLowerCase().includes(needle),
				),
		)
		.map((inbox) => ({ name: inboxName(inbox), value: String(inbox.id) }));
	return { results };
}

// Inboxes for the trigger's dropdown, after the choice of every inbox.
export async function getInboxes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	const inboxes = listOf(await bluepingApiRequest.call(this, { method: 'GET', path: '/v1/inboxes' }));
	return [
		{ name: 'All Inboxes', value: '' },
		...inboxes
			.filter((inbox) => typeof inbox.id === 'string')
			.map((inbox) => ({ name: inboxName(inbox), value: String(inbox.id) })),
	];
}

/**
 * Splits a list of addresses written in one field: commas or semicolons between them, a display name
 * in quotes or before an address in angle brackets ("Ruiz, Ana" <ana@example.com>) kept whole.
 */
export function addressesOf(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(addressesOf);
	if (typeof value !== 'string') return [];
	const out: string[] = [];
	let current = '';
	let quoted = false;
	let angled = false;
	for (const char of value) {
		if (char === '"') quoted = !quoted;
		else if (char === '<') angled = true;
		else if (char === '>') angled = false;
		if ((char === ',' || char === ';' || char === '\n') && !quoted && !angled) {
			if (current.trim()) out.push(current.trim());
			current = '';
		} else {
			current += char;
		}
	}
	if (current.trim()) out.push(current.trim());
	return out;
}

/**
 * The Idempotency-Key a send uses when the user sets none. It is the same for every try of one item in
 * one run of the node, so "Retry On Fail" can never send twice, and different for anything else: another
 * execution, another loop run, another item, or another message.
 */
export function automaticIdempotencyKey(
	this: IExecuteFunctions,
	itemIndex: number,
	message: IDataObject,
): string | undefined {
	const executionId = textOf(this.getExecutionId());
	// Without an execution ID, two runs could share a key and the second message would be dropped.
	if (!executionId) return undefined;
	let runIndex = 0;
	try {
		runIndex = Number(this.getWorkflowDataProxy(itemIndex).$thisRunIndex) || 0;
	} catch {
		// Some contexts have no data proxy. The content in the key still tells two messages apart.
		runIndex = 0;
	}
	const seed = JSON.stringify([executionId, this.getNode().id, runIndex, itemIndex, message]);
	return `n8n-${createHash('sha256').update(seed).digest('hex').slice(0, 48)}`;
}

const addressText = (value: unknown): string | undefined => {
	if (!isObject(value)) return undefined;
	const address = textOf(value.address);
	const name = textOf(value.name);
	return address && name ? `${name} <${address}>` : address;
};

/**
 * A message in ten fields, the ones a workflow reads most: who wrote, the subject, the text, the codes
 * and links Blueping read in it, and whether its sender is proven. `text` is the whole text when the
 * message was read one by one, and the start Blueping keeps in lists otherwise.
 */
export function simplifyMessage(message: IDataObject): IDataObject {
	const codes = Array.isArray(message.codes) ? message.codes.filter(isObject) : [];
	const links = Array.isArray(message.links) ? message.links.filter(isObject) : [];
	const auth = isObject(message.auth) ? message.auth : {};
	return {
		id: message.id,
		thread_id: message.thread_id,
		direction: message.direction,
		from: addressText(message.from) ?? null,
		subject: message.subject,
		date: message.date,
		text: typeof message.text === 'string' ? message.text : message.extracted_text,
		codes: codes.map((code) => code.value),
		links: links.map((link) => link.url),
		auth_verdict: auth.verdict ?? null,
	};
}
