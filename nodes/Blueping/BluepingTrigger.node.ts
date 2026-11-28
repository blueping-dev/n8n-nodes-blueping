import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { bluepingApiRequest, getInboxes, isNotFound, isObject, listOf, textOf } from './GenericFunctions';
import { verifySignature } from './signature';

// The event the trigger subscribes to: mail that reached an inbox. Held mail has its own event,
// email.held, so a workflow never hands it to a model by itself.
export const EMAIL_RECEIVED = 'email.received';

// What the trigger keeps between activations, in the workflow's static data for this node.
interface Registration extends IDataObject {
	webhookId?: string;
	webhookSecret?: string;
}

// The same address, however either side spelled it (case of the host, a default port).
function sameUrl(registered: unknown, wanted: string | undefined): boolean {
	if (typeof registered !== 'string' || !wanted) return false;
	try {
		return new URL(registered).href === new URL(wanted).href;
	} catch {
		return registered === wanted;
	}
}

async function removeWebhook(this: IHookFunctions, id: string): Promise<void> {
	try {
		await bluepingApiRequest.call(this, {
			method: 'DELETE',
			path: `/v1/webhooks/${encodeURIComponent(id)}`,
		});
	} catch (error) {
		// Already gone is what we wanted.
		if (!isNotFound(error)) throw new NodeApiError(this.getNode(), error as JsonObject);
	}
}

/**
 * The item a new email gives a workflow: the email as the API lists it, the address it reached, and
 * its first code and first verify or sign-in link, read by Blueping, for mapping in one click.
 */
export function emailItem(event: IDataObject): IDataObject | null {
	const data = isObject(event.data) ? event.data : {};
	const message = isObject(data.message) ? data.message : null;
	if (!message || typeof message.id !== 'string') return null;
	const inbox = isObject(data.inbox) ? data.inbox : {};
	const codes = Array.isArray(message.codes) ? message.codes.filter(isObject) : [];
	const links = Array.isArray(message.links) ? message.links.filter(isObject) : [];
	const signIn = links.find((link) => link.kind === 'verify' || link.kind === 'login');
	return {
		...message,
		inbox_address: inbox.address ?? null,
		code: codes[0]?.value ?? null,
		link: signIn?.url ?? null,
	};
}

export class BluepingTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Blueping Trigger',
		name: 'bluepingTrigger',
		icon: { light: 'file:../../icons/blueping.svg', dark: 'file:../../icons/blueping.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: 'New email',
		description: 'Starts the workflow when an email arrives in a Blueping inbox',
		defaults: {
			name: 'Blueping Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'bluepingApi',
				required: true,
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName: 'Inbox Name or ID',
				name: 'inboxId',
				type: 'options',
				default: '',
				typeOptions: { loadOptionsMethod: 'getInboxes' },
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
			},
			{
				displayName:
					'Starts for each email that reaches the inbox, or any inbox of this agent. Email Blueping holds, because its sender failed authentication or it carries text aimed at an AI model, waits for a person and never starts the workflow.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
		],
	};

	methods = {
		loadOptions: {
			getInboxes,
		},
	};

	webhookMethods = {
		default: {
			// True only when the endpoint saved for this node still exists with this node's URL and event.
			// A URL that differs belongs to the other mode (test or production): it is left alone.
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const registration = this.getWorkflowStaticData('node') as Registration;
				if (!registration.webhookId || !registration.webhookSecret) return false;
				let endpoint: IDataObject;
				try {
					endpoint = await bluepingApiRequest.call(this, {
						method: 'GET',
						path: `/v1/webhooks/${encodeURIComponent(registration.webhookId)}`,
					});
				} catch (error) {
					if (isNotFound(error)) {
						this.logger.info(
							'Blueping Trigger: the saved webhook no longer exists, it will be created again',
						);
						delete registration.webhookId;
						delete registration.webhookSecret;
						return false;
					}
					throw new NodeApiError(this.getNode(), error as JsonObject);
				}
				const events = Array.isArray(endpoint.events) ? endpoint.events : [];
				return (
					sameUrl(endpoint.url, this.getNodeWebhookUrl('default')) &&
					endpoint.enabled !== false &&
					(events.includes(EMAIL_RECEIVED) || events.includes('*'))
				);
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const url = this.getNodeWebhookUrl('default');
				if (!url) {
					throw new NodeOperationError(this.getNode(), 'n8n gave this trigger no webhook URL');
				}
				// This URL is unique to this node, so an endpoint that already holds it was made by this node
				// before. Its secret is lost: remove it rather than receive twice.
				const existing = listOf(
					await bluepingApiRequest.call(this, { method: 'GET', path: '/v1/webhooks' }),
				);
				for (const endpoint of existing) {
					if (sameUrl(endpoint.url, url) && typeof endpoint.id === 'string') {
						await removeWebhook.call(this, endpoint.id);
					}
				}
				const created = await bluepingApiRequest.call(this, {
					method: 'POST',
					path: '/v1/webhooks',
					body: { url, events: [EMAIL_RECEIVED] },
				});
				if (typeof created.id !== 'string' || typeof created.secret !== 'string') {
					throw new NodeOperationError(
						this.getNode(),
						'Blueping created the webhook without returning its ID and secret. Deactivate and activate the workflow to try again.',
					);
				}
				const registration = this.getWorkflowStaticData('node') as Registration;
				registration.webhookId = created.id;
				registration.webhookSecret = created.secret;
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				const registration = this.getWorkflowStaticData('node') as Registration;
				if (registration.webhookId) {
					try {
						await removeWebhook.call(this, registration.webhookId);
					} catch (error) {
						this.logger.warn('Blueping Trigger could not remove its webhook', {
							error: (error as Error).message,
						});
						return false;
					}
				}
				delete registration.webhookId;
				delete registration.webhookSecret;
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const registration = this.getWorkflowStaticData('node') as Registration;
		const request = this.getRequestObject();
		const header = this.getHeaderData()['blueping-signature'];
		// The signature covers the exact bytes Blueping sent, so it is checked against the raw body.
		if (!request.rawBody && typeof request.readRawBody === 'function') await request.readRawBody();
		const rawBody = request.rawBody ?? JSON.stringify(this.getBodyData());
		const check = verifySignature(
			rawBody,
			Array.isArray(header) ? header.join(',') : header,
			registration.webhookSecret ?? '',
			Date.now(),
		);
		if (!check.valid) {
			this.logger.warn(`Blueping Trigger refused a request: ${check.reason}`);
			this.getResponseObject().status(401).json({ error: check.reason });
			return { noWebhookResponse: true };
		}

		const event = this.getBodyData();
		// Another event type, such as a test ping sent to every endpoint: acknowledged, nothing starts.
		const item = event.type === EMAIL_RECEIVED ? emailItem(event) : null;
		const inboxId = textOf(this.getNodeParameter('inboxId', ''));
		if (!item || (inboxId && item.inbox_id !== inboxId)) {
			return { webhookResponse: { received: true } };
		}
		return { workflowData: [this.helpers.returnJsonArray([item])] };
	}
}
