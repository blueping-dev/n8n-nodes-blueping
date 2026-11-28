import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, beforeEach, describe, it } from 'node:test';

import { INBOXES, LIVE_KEY, sign, startFakeBlueping } from './helpers/fake-blueping.mjs';
import { hookContext, loadOptionsContext, webhookContext } from './helpers/n8n-context.mjs';

const require = createRequire(import.meta.url);
const { BluepingTrigger } = require('../dist/nodes/Blueping/BluepingTrigger.node.js');
const { verifySignature } = require('../dist/nodes/Blueping/signature.js');

const [SUPPORT, SIGNUPS] = INBOXES;
const PRODUCTION_URL = 'https://n8n.example.com/webhook/7f3c1a2e/webhook';
const TEST_URL = 'https://n8n.example.com/webhook-test/7f3c1a2e/webhook';

let api;
before(async () => {
	api = await startFakeBlueping();
});
after(() => api.close());
beforeEach(() => api.reset());

const trigger = new BluepingTrigger();
const hooks = trigger.webhookMethods.default;
const workflow = (overrides = {}) => hookContext({ baseUrl: api.baseUrl, apiKey: LIVE_KEY, webhookUrl: PRODUCTION_URL, ...overrides });

describe('Blueping Trigger description', () => {
	it('is a webhook trigger with no input, the Blueping credential and an inbox choice', () => {
		const { description } = trigger;
		assert.deepEqual(description.inputs, []);
		assert.deepEqual(description.group, ['trigger']);
		assert.equal(description.webhooks[0].httpMethod, 'POST');
		assert.deepEqual(description.credentials, [{ name: 'bluepingApi', required: true }]);
		const inbox = description.properties.find((property) => property.name === 'inboxId');
		assert.equal(inbox.default, '');
		assert.equal(inbox.typeOptions.loadOptionsMethod, 'getInboxes');
	});

	it('lists every inbox first, then each one', async () => {
		const options = await trigger.methods.loadOptions.getInboxes.call(loadOptionsContext({ baseUrl: api.baseUrl, apiKey: LIVE_KEY }));
		assert.deepEqual(options, [
			{ name: 'All Inboxes', value: '' },
			{ name: 'acme-support@blueping.dev (Acme Support)', value: SUPPORT.id },
			{ name: 'acme-signups@blueping.dev', value: SIGNUPS.id },
		]);
	});
});

describe('activation', () => {
	it('subscribes its URL to email.received, and keeps the ID and secret', async () => {
		const context = workflow();
		assert.equal(await hooks.checkExists.call(context), false);
		assert.equal(await hooks.create.call(context), true);
		const [list, create] = api.take();
		assert.equal(list.method, 'GET');
		assert.equal(list.path, '/v1/webhooks');
		assert.equal(create.method, 'POST');
		assert.deepEqual(create.body, { url: PRODUCTION_URL, events: ['email.received'] });
		const [endpoint] = api.state.webhooks;
		assert.equal(context.staticData.webhookId, endpoint.id);
		assert.equal(context.staticData.webhookSecret, endpoint.secret);
	});

	it('finds its own webhook again when nothing changed', async () => {
		const context = workflow();
		await hooks.create.call(context);
		api.take();
		assert.equal(await hooks.checkExists.call(context), true);
		assert.equal(api.take()[0].path, `/v1/webhooks/${context.staticData.webhookId}`);
	});

	it('leaves the other mode alone: the test URL and the production URL are two webhooks', async () => {
		const production = workflow();
		await hooks.create.call(production);
		const testing = workflow({ webhookUrl: TEST_URL, staticData: {} });
		assert.equal(await hooks.checkExists.call(testing), false);
		await hooks.create.call(testing);
		assert.deepEqual(api.state.webhooks.map((endpoint) => endpoint.url).sort(), [PRODUCTION_URL, TEST_URL].sort());
		// The production registration is still its own: seen from the test URL, it isn't this one.
		const crossed = workflow({ webhookUrl: TEST_URL, staticData: production.staticData });
		assert.equal(await hooks.checkExists.call(crossed), false);
		assert.equal(await hooks.checkExists.call(production), true);
	});

	it('creates the webhook again when it was removed in the dashboard', async () => {
		const context = workflow();
		await hooks.create.call(context);
		api.state.webhooks.length = 0;
		assert.equal(await hooks.checkExists.call(context), false);
		assert.equal(context.staticData.webhookId, undefined);
		assert.match(context.logger.lines.at(-1).message, /no longer exists/);
	});

	it('replaces an endpoint left on its URL, whose secret is lost', async () => {
		const context = workflow();
		await hooks.create.call(context);
		const stale = context.staticData.webhookId;
		context.staticData.webhookSecret = undefined;
		assert.equal(await hooks.checkExists.call(context), false);
		await hooks.create.call(context);
		assert.equal(api.state.webhooks.length, 1);
		assert.notEqual(api.state.webhooks[0].id, stale);
	});

	it('removes the webhook on deactivation, and is fine when it is already gone', async () => {
		const context = workflow();
		await hooks.create.call(context);
		assert.equal(await hooks.delete.call(context), true);
		assert.equal(api.state.webhooks.length, 0);
		assert.equal(context.staticData.webhookId, undefined);
		await hooks.create.call(context);
		api.state.webhooks.length = 0;
		assert.equal(await hooks.delete.call(context), true);
	});

	it('passes on a refusal to subscribe', async () => {
		api.state.failNext = { status: 409, code: 'too_many_webhooks', message: 'An agent can have 10 webhooks. Remove one first.' };
		await assert.rejects(hooks.create.call(workflow()), /An agent can have 10 webhooks/);
	});
});

describe('deliveries', () => {
	async function activated(inboxId = '') {
		const context = workflow({ inboxId });
		await hooks.create.call(context);
		return context.staticData;
	}
	const deliver = (staticData, event, { inboxId = '', secret = staticData.webhookSecret, timestamp, keepRawBody = true } = {}) => {
		const rawBody = JSON.stringify(event);
		const context = webhookContext({ rawBody, headers: { 'Blueping-Signature': sign(secret, rawBody, timestamp) }, inboxId, staticData, keepRawBody });
		return { context, result: trigger.webhook.call(context) };
	};

	it('starts the workflow with the new email and the address it reached', async () => {
		const staticData = await activated();
		const { event, message } = api.receive();
		const answer = await deliver(staticData, event).result;
		const [[item]] = answer.workflowData;
		assert.deepEqual(item.json, { ...message, inbox_address: SIGNUPS.address, code: '650213', link: null });
		assert.deepEqual(item.json.codes, [{ value: '650213' }]);
	});

	it('reads the raw body when n8n has not yet', async () => {
		const staticData = await activated();
		const { event } = api.receive();
		const { context, result } = deliver(staticData, event, { keepRawBody: false });
		assert.ok((await result).workflowData);
		assert.equal(context.request.readCalls, 1);
	});

	it('starts only for its inbox when one is chosen', async () => {
		const staticData = await activated(SUPPORT.id);
		const elsewhere = api.receive({ inboxId: SIGNUPS.id }).event;
		assert.deepEqual(await deliver(staticData, elsewhere, { inboxId: SUPPORT.id }).result, { webhookResponse: { received: true } });
		const here = api.receive({ inboxId: SUPPORT.id, subject: 'Order 4822' }).event;
		const [[item]] = (await deliver(staticData, here, { inboxId: SUPPORT.id }).result).workflowData;
		assert.equal(item.json.subject, 'Order 4822');
	});

	it('acknowledges a test ping and other events without starting', async () => {
		const staticData = await activated();
		const ping = { id: 'evt_ping', type: 'test.ping', created_at: new Date().toISOString(), livemode: true, data: {} };
		assert.deepEqual(await deliver(staticData, ping).result, { webhookResponse: { received: true } });
		const held = api.receive({ held: true }).event;
		assert.equal(held.type, 'email.held');
		assert.deepEqual(await deliver(staticData, held).result, { webhookResponse: { received: true } });
	});

	it('refuses a forged or stale delivery with 401 and starts nothing', async () => {
		const staticData = await activated();
		const { event } = api.receive();
		const forged = deliver(staticData, event, { secret: 'whsec_wrong' });
		assert.deepEqual(await forged.result, { noWebhookResponse: true });
		assert.equal(forged.context.response.statusCode, 401);
		assert.match(forged.context.response.body.error, /does not match/);
		const stale = deliver(staticData, event, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
		assert.deepEqual(await stale.result, { noWebhookResponse: true });
		assert.match(stale.context.response.body.error, /3600 seconds away from now/);
	});
});

describe('signature check', () => {
	it('accepts a header with several v1 values, one of them right', () => {
		const body = '{"type":"email.received"}';
		const now = Date.now();
		const timestamp = Math.floor(now / 1000);
		const good = sign('whsec_a', body, timestamp).split('v1=')[1];
		assert.deepEqual(verifySignature(body, `t=${timestamp},v1=00ff,v1=${good}`, 'whsec_a', now), { valid: true });
		assert.equal(verifySignature(body, `t=${timestamp}`, 'whsec_a', now).valid, false);
		assert.equal(verifySignature(body, undefined, 'whsec_a', now).valid, false);
		assert.equal(verifySignature(body, `t=${timestamp},v1=${good}`, '', now).valid, false);
	});
});
