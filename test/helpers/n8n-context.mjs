// Just enough of n8n's node contexts to run the built nodes: parameters, credentials, static data, and
// httpRequestWithAuthentication applying the credential's `authenticate` block the way n8n does, over
// real HTTP to the fake API.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { NodeApiError } = require('n8n-workflow');
const { BluepingApi } = require('../../dist/credentials/BluepingApi.credentials.js');

const NODE = { id: 'node-1', name: 'Blueping', type: 'n8n-nodes-blueping.blueping', typeVersion: 1, position: [0, 0], parameters: {} };

// Resolves the "={{$credentials.x}}" expressions credential classes use.
export function resolveExpression(template, credentials) {
	if (typeof template !== 'string' || !template.startsWith('=')) return template;
	return template.slice(1).replace(/\{\{\s*\$credentials\??\.(\w+)\s*\}\}/g, (_, name) => String(credentials[name] ?? ''));
}

function httpHelper(credentials, calls) {
	return async function httpRequestWithAuthentication(credentialType, options) {
		if (credentialType !== 'bluepingApi') throw new Error(`Unknown credential type ${credentialType}`);
		const authenticate = new BluepingApi().authenticate;
		const headers = { ...(options.headers ?? {}) };
		for (const [name, template] of Object.entries(authenticate.properties.headers ?? {})) {
			headers[name] = resolveExpression(template, credentials);
		}
		const url = new URL(options.baseURL ? `${options.baseURL.replace(/\/+$/, '')}/${options.url.replace(/^\/+/, '')}` : options.url);
		for (const [name, value] of Object.entries(options.qs ?? {})) url.searchParams.set(name, String(value));
		let body;
		if (options.body !== undefined) {
			body = JSON.stringify(options.body);
			headers['Content-Type'] = 'application/json';
		}
		calls.push({ credentialType, options, url: url.toString(), headers });
		let response;
		try {
			response = await fetch(url, { method: options.method ?? 'GET', headers, body });
		} catch (error) {
			throw new NodeApiError(NODE, { message: error.message, code: error.cause?.code });
		}
		const text = await response.text();
		let parsed = text;
		if (options.json && text) {
			try {
				parsed = JSON.parse(text);
			} catch {
				parsed = text;
			}
		}
		if (!options.ignoreHttpStatusErrors && response.status >= 400) {
			throw new NodeApiError(NODE, { message: `Request failed with status code ${response.status}`, httpCode: String(response.status) });
		}
		if (!options.returnFullResponse) return parsed;
		return {
			body: parsed,
			headers: Object.fromEntries(response.headers),
			statusCode: response.status,
			statusMessage: response.statusText,
		};
	};
}

const returnJsonArray = (items) => (Array.isArray(items) ? items : [items]).map((json) => ({ json }));

function logger() {
	const lines = [];
	const log = (level) => (message, meta) => lines.push({ level, message, meta });
	return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}

// The value of a parameter for one item: a resource locator gives its value with extractValue.
function parameterValue(parameters, name, itemIndex, fallback, options) {
	const source = typeof parameters === 'function' ? parameters(itemIndex) : parameters;
	let value = Object.prototype.hasOwnProperty.call(source, name) ? source[name] : fallback;
	if (value === undefined) throw new Error(`Could not get parameter "${name}"`);
	if (options?.extractValue && value && typeof value === 'object' && '__rl' in value) value = value.value;
	return value;
}

// The binary data helpers an execute context has, over the items' binary fields ({ data: base64 }).
function binaryHelpers(items) {
	const field = (itemIndex, name) => {
		const binary = items[itemIndex]?.binary?.[name];
		if (!binary) throw new Error(`This operation expects the node's input data to contain a binary file '${name}', but none was found [item ${itemIndex}]`);
		return binary;
	};
	return {
		assertBinaryData: (itemIndex, name) => field(itemIndex, name),
		getBinaryDataBuffer: async (itemIndex, name) => Buffer.from(field(itemIndex, name).data, 'base64'),
	};
}

export function executeContext({ baseUrl, apiKey, parameters, items = [{ json: {} }], executionId = 'exec-1', runIndex = 0, continueOnFail = false }) {
	const credentials = { apiKey, baseUrl };
	const calls = [];
	return {
		calls,
		logger: logger(),
		getInputData: () => items,
		getNodeParameter: (name, itemIndex, fallback, options) => parameterValue(parameters, name, itemIndex, fallback, options),
		getCredentials: async () => credentials,
		getNode: () => NODE,
		getExecutionId: () => executionId,
		getWorkflowDataProxy: () => ({ $thisRunIndex: runIndex }),
		continueOnFail: () => continueOnFail,
		helpers: {
			httpRequestWithAuthentication: httpHelper(credentials, calls),
			returnJsonArray,
			...binaryHelpers(items),
		},
	};
}

export function loadOptionsContext({ baseUrl, apiKey }) {
	const credentials = { apiKey, baseUrl };
	const calls = [];
	return {
		calls,
		logger: logger(),
		getCredentials: async () => credentials,
		getNode: () => NODE,
		helpers: { httpRequestWithAuthentication: httpHelper(credentials, calls) },
	};
}

// One workflow's view of the trigger: static data persists across calls, like n8n's for the node.
export function hookContext({ baseUrl, apiKey, webhookUrl, inboxId = '', staticData = {} }) {
	const credentials = { apiKey, baseUrl };
	const calls = [];
	const context = {
		calls,
		staticData,
		webhookUrl,
		inboxId,
		logger: logger(),
		getNodeWebhookUrl: () => context.webhookUrl,
		getNodeParameter: (name, fallback) => (name === 'inboxId' ? context.inboxId : fallback),
		getWorkflowStaticData: () => staticData,
		getCredentials: async () => credentials,
		getNode: () => ({ ...NODE, name: 'Blueping Trigger', type: 'n8n-nodes-blueping.bluepingTrigger' }),
		helpers: { httpRequestWithAuthentication: httpHelper(credentials, calls) },
	};
	return context;
}

// An incoming delivery as n8n hands it to the trigger's webhook() method.
export function webhookContext({ rawBody, headers, inboxId = '', staticData, keepRawBody = true }) {
	const request = {
		rawBody: keepRawBody ? Buffer.from(rawBody, 'utf8') : undefined,
		readCalls: 0,
		async readRawBody() {
			this.readCalls++;
			this.rawBody = Buffer.from(rawBody, 'utf8');
		},
	};
	const response = {
		statusCode: undefined,
		body: undefined,
		status(code) {
			this.statusCode = code;
			return this;
		},
		json(body) {
			this.body = body;
			return this;
		},
	};
	return {
		request,
		response,
		logger: logger(),
		getWorkflowStaticData: () => staticData,
		getRequestObject: () => request,
		getResponseObject: () => response,
		getHeaderData: () => Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])),
		getBodyData: () => JSON.parse(rawBody),
		getNodeParameter: (name, fallback) => (name === 'inboxId' ? inboxId : fallback),
		getNode: () => ({ ...NODE, name: 'Blueping Trigger' }),
		helpers: { returnJsonArray },
	};
}

// A resource locator value, as n8n stores it.
export const locator = (value, mode = 'id') => ({ __rl: true, mode, value });
