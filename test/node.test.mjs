import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, beforeEach, describe, it } from 'node:test';

import { INBOXES, LIVE_KEY, startFakeBlueping } from './helpers/fake-blueping.mjs';
import { executeContext, loadOptionsContext, locator } from './helpers/n8n-context.mjs';

const require = createRequire(import.meta.url);
const { Blueping } = require('../dist/nodes/Blueping/Blueping.node.js');
const { NodeApiError, NodeOperationError } = require('n8n-workflow');

const [SUPPORT, SIGNUPS] = INBOXES;

let api;
before(async () => {
	api = await startFakeBlueping();
});
after(() => api.close());
beforeEach(() => api.reset());

const node = new Blueping();
const run = (parameters, extra = {}) => {
	const context = executeContext({ baseUrl: api.baseUrl, apiKey: LIVE_KEY, parameters, ...extra });
	return { context, result: node.execute.call(context) };
};
const output = async (parameters, extra) => (await run(parameters, extra).result)[0].map((item) => item.json);
const sendParameters = (overrides = {}) => ({
	resource: 'message',
	operation: 'send',
	inboxId: locator(SUPPORT.id),
	to: 'ana@example.com',
	subject: 'Your invoice',
	text: 'Hi Ana, your invoice for November is attached.',
	sendOptions: {},
	...overrides,
});

describe('node description', () => {
	it('is an action node an AI Agent can use as a tool', () => {
		assert.equal(node.description.usableAsTool, true);
		assert.equal(node.description.name, 'blueping');
		assert.deepEqual(node.description.credentials, [{ name: 'bluepingApi', required: true }]);
	});

	it('offers the email operations and nothing from the phone era', () => {
		const operations = Object.fromEntries(
			node.description.properties
				.filter((property) => property.name === 'operation')
				.map((property) => [property.displayOptions.show.resource[0], property.options.map((option) => option.value)]),
		);
		assert.deepEqual(operations, { inbox: ['create', 'getAll'], message: ['get', 'getAll', 'reply', 'send', 'waitForCode'] });
		const resources = node.description.properties.find((property) => property.name === 'resource').options.map((option) => option.value);
		assert.deepEqual(resources, ['inbox', 'message']);
	});
});

describe('inbox', () => {
	it('creates an inbox with a username, a display name and a client ID', async () => {
		const [inbox] = await output({ resource: 'inbox', operation: 'create', username: 'Acme-Billing', additionalFields: { displayName: 'Acme Billing', clientId: 'billing' } });
		assert.equal(inbox.address, 'acme-billing@blueping.dev');
		const [request] = api.take();
		assert.equal(request.method, 'POST');
		assert.equal(request.path, '/v1/inboxes');
		assert.deepEqual(request.body, { username: 'acme-billing', display_name: 'Acme Billing', client_id: 'billing' });
		assert.equal(request.headers.authorization, `Bearer ${LIVE_KEY}`);
	});

	it('creates an inbox with a generated address when no username is given', async () => {
		const [inbox] = await output({ resource: 'inbox', operation: 'create', username: '', additionalFields: {} });
		assert.match(inbox.address, /^quiet-harbor-\d+@blueping\.dev$/);
		assert.deepEqual(api.take()[0].body, {});
	});

	it("returns the existing inbox for a username the agent already has", async () => {
		const [inbox] = await output({ resource: 'inbox', operation: 'create', username: SUPPORT.username, additionalFields: {} });
		assert.equal(inbox.id, SUPPORT.id);
	});

	it("passes on Blueping's refusal with what to do next", async () => {
		api.state.inboxLimit = 2;
		try {
			await assert.rejects(run({ resource: 'inbox', operation: 'create', username: '', additionalFields: {} }).result, (error) => {
				assert.ok(error instanceof NodeApiError);
				assert.match(error.message, /This plan holds 2 inboxes, all in use/);
				assert.match(error.description, /^Next: Delete an inbox, or move to Developer for 50\./);
				assert.match(error.description, /Code: inbox_limit_reached/);
				assert.match(error.description, /More about it: https:\/\/blueping\.dev\/docs\/errors#inbox_limit_reached/);
				assert.match(error.description, /Request ID: req_/);
				assert.equal(error.httpCode, '429');
				return true;
			});
		} finally {
			api.state.inboxLimit = 3;
		}
	});

	it('lists inboxes, with a search and a limit', async () => {
		const all = await output({ resource: 'inbox', operation: 'getAll', returnAll: true, filters: {} });
		assert.deepEqual(all.map((inbox) => inbox.id), [SUPPORT.id, SIGNUPS.id]);
		const found = await output({ resource: 'inbox', operation: 'getAll', returnAll: false, limit: 1, filters: { search: 'signups' } });
		assert.deepEqual(found.map((inbox) => inbox.id), [SIGNUPS.id]);
		assert.deepEqual(api.take().map((request) => request.query), [{}, { q: 'signups' }]);
	});
});

describe('send', () => {
	it('sends an email with cc, bcc, html and a key that survives retries', async () => {
		const parameters = sendParameters({
			to: '"Ruiz, Ana" <ana@example.com>, bob@example.com',
			sendOptions: { cc: 'carol@example.com', bcc: 'records@example.com; audit@example.com', html: '<p>Hi Ana</p>' },
		});
		const [sent] = await output(parameters);
		assert.equal(sent.status, 'sent');
		assert.match(sent.id, /^em_/);
		const [request] = api.take();
		assert.equal(request.path, `/v1/inboxes/${SUPPORT.id}/messages`);
		assert.deepEqual(request.body, {
			to: ['"Ruiz, Ana" <ana@example.com>', 'bob@example.com'],
			subject: 'Your invoice',
			cc: ['carol@example.com'],
			bcc: ['records@example.com', 'audit@example.com'],
			text: 'Hi Ana, your invoice for November is attached.',
			html: '<p>Hi Ana</p>',
		});
		assert.match(request.headers['idempotency-key'], /^n8n-[0-9a-f]{48}$/);

		// n8n's "Retry On Fail" runs the same item again: same key, same answer, one email.
		const [again] = await output(parameters);
		assert.equal(again.id, sent.id);
		assert.equal(api.take()[0].headers['idempotency-key'], request.headers['idempotency-key']);
		assert.equal(api.state.messages.filter((message) => message.direction === 'out').length, 1);

		// Another execution is another email.
		await output(parameters, { executionId: 'exec-2' });
		assert.notEqual(api.take()[0].headers['idempotency-key'], request.headers['idempotency-key']);
	});

	it('takes one address as a string, and the key the user sets', async () => {
		await output(sendParameters({ sendOptions: { idempotencyKey: 'invoice-1042' } }));
		const [request] = api.take();
		assert.equal(request.body.to, 'ana@example.com');
		assert.equal(request.headers['idempotency-key'], 'invoice-1042');
	});

	it('attaches binary fields as base64 files', async () => {
		const pdf = Buffer.from('%PDF-1.4 invoice');
		const items = [{ json: {}, binary: { invoice: { data: pdf.toString('base64'), mimeType: 'application/pdf', fileName: 'invoice-1042.pdf' } } }];
		await output(sendParameters({ sendOptions: { attachments: 'invoice' } }), { items });
		assert.deepEqual(api.take()[0].body.attachments, [{ filename: 'invoice-1042.pdf', content_type: 'application/pdf', content_base64: pdf.toString('base64') }]);
	});

	it('finds the inbox by its address', async () => {
		await output(sendParameters({ inboxId: locator(SIGNUPS.address) }));
		const [lookup, send] = api.take();
		assert.equal(lookup.path, '/v1/inboxes');
		assert.deepEqual(lookup.query, { q: 'acme-signups' });
		assert.equal(send.path, `/v1/inboxes/${SIGNUPS.id}/messages`);
	});

	it('says so when no inbox has the address', async () => {
		await assert.rejects(run(sendParameters({ inboxId: locator('nobody@blueping.dev') })).result, (error) => {
			assert.ok(error instanceof NodeOperationError);
			assert.match(error.message, /No inbox of this agent has the address nobody@blueping\.dev/);
			return true;
		});
	});

	it('refuses an email with no text and no HTML before calling', async () => {
		await assert.rejects(run(sendParameters({ text: '  ' })).result, /Add a 'Text', an 'HTML' option, or both/);
		assert.deepEqual(api.take(), []);
	});

	it('refuses more than 10 recipients before calling', async () => {
		const to = Array.from({ length: 11 }, (_, index) => `p${index}@example.com`).join(', ');
		await assert.rejects(run(sendParameters({ to })).result, /10 addresses at most/);
		assert.deepEqual(api.take(), []);
	});

	it('asks Blueping to refuse instead of queueing when the option says so, and shows a queued send', async () => {
		await output(sendParameters({ sendOptions: { ifLimited: 'refuse' } }));
		assert.equal(api.take()[0].body.if_limited, 'refuse');
		api.state.queueNext = true;
		const [queued] = await output(sendParameters({ subject: 'Later' }));
		assert.equal(queued.status, 'queued');
		assert.ok(queued.sends_at);
		assert.match(queued.next_action, /goes out by itself/);
	});

	it('keeps going after a refusal with Continue On Fail', async () => {
		const items = [{ json: {} }, { json: {} }];
		const parameters = (index) => sendParameters({ to: index === 0 ? 'not an address' : 'ana@example.com' });
		const [results] = await run(parameters, { items, continueOnFail: true }).result;
		assert.match(results[0].json.error, /This address can't be read/);
		assert.equal(results[1].json.status, 'sent');
		assert.deepEqual(results.map((item) => item.pairedItem), [{ item: 0 }, { item: 1 }]);
	});
});

describe('reply', () => {
	it('answers an email in its thread, to everyone with Reply All', async () => {
		const original = api.state.messages.find((message) => message.subject === 'Order 4821');
		const [sent] = await output({ resource: 'message', operation: 'reply', messageId: original.id, text: 'It ships today.', replyOptions: { replyAll: true } });
		assert.equal(sent.thread_id, original.thread_id);
		const [request] = api.take();
		assert.equal(request.path, `/v1/messages/${original.id}/reply`);
		assert.deepEqual(request.body, { reply_all: true, text: 'It ships today.' });
		assert.match(request.headers['idempotency-key'], /^n8n-/);
	});

	it("passes on the refusal to answer held mail", async () => {
		const held = api.state.messages.find((message) => message.safety.held);
		await assert.rejects(run({ resource: 'message', operation: 'reply', messageId: held.id, text: 'Sure', replyOptions: {} }).result, (error) => {
			assert.match(error.message, /This message is held/);
			assert.match(error.description, /Code: message_held/);
			return true;
		});
	});
});

describe('get and get many', () => {
	it('reads one email whole, raw or simplified', async () => {
		const original = api.state.messages.find((message) => message.subject === 'Order 4821');
		const [raw] = await output({ resource: 'message', operation: 'get', messageId: original.id, simplify: false });
		assert.match(raw.text, /The whole text/);
		assert.equal(raw.html, '<p>Hi, where is order 4821?</p>');
		assert.equal(raw.attachments[0].filename, 'receipt.pdf');
		const [simple] = await output({ resource: 'message', operation: 'get', messageId: original.id, simplify: true });
		assert.deepEqual(Object.keys(simple), ['id', 'thread_id', 'direction', 'from', 'subject', 'date', 'text', 'codes', 'links', 'auth_verdict']);
		assert.equal(simple.from, 'Ana Ruiz <ana@example.com>');
		assert.match(simple.text, /The whole text/);
	});

	it('lists an inbox newest first, held mail left out, through every page with Return All', async () => {
		for (let index = 0; index < 120; index++) api.receive({ inboxId: SUPPORT.id, subject: `Note ${index}`, text: `Note ${index}`, codes: [] });
		const all = await output({ resource: 'message', operation: 'getAll', inboxId: locator(SUPPORT.id), returnAll: true, simplify: false, filters: {} });
		assert.equal(all.length, 122);
		assert.equal(all[0].subject, 'Note 119');
		assert.ok(!all.some((message) => message.safety.held));
		const pages = api.take();
		assert.deepEqual(pages.map((request) => [request.query.limit, request.query.cursor]), [['100', undefined], ['100', '100']]);
	});

	it('lists with a limit, a search, a thread, held mail, simplified', async () => {
		const found = await output({ resource: 'message', operation: 'getAll', inboxId: locator(SUPPORT.id), returnAll: false, limit: 5, simplify: true, filters: { search: 'act now', includeHeld: true, threadId: '' } });
		assert.equal(found.length, 1);
		assert.equal(found[0].subject, 'Act now');
		assert.equal(found[0].auth_verdict, 'fail');
		assert.deepEqual(api.take()[0].query, { q: 'act now', include: 'held', limit: '5' });
	});

	it('reads what arrived since a message, oldest first, following next_since', async () => {
		const first = api.receive({ inboxId: SIGNUPS.id, subject: 'One' }).message;
		api.receive({ inboxId: SIGNUPS.id, subject: 'Two' });
		api.receive({ inboxId: SIGNUPS.id, subject: 'Three' });
		const since = await output({ resource: 'message', operation: 'getAll', inboxId: locator(SIGNUPS.id), returnAll: true, simplify: true, filters: { since: first.id } });
		assert.deepEqual(since.map((message) => message.subject), ['Two', 'Three']);
		assert.deepEqual(api.take().map((request) => request.query.since), [first.id, since[1].id]);
	});
});

describe('wait for code', () => {
	const waitParameters = (overrides = {}) => ({ resource: 'message', operation: 'waitForCode', inboxId: locator(SIGNUPS.id), waitSeconds: 3, codeOptions: {}, ...overrides });

	it('returns the code and the link with the sender and its verdict', async () => {
		const [code] = await output(waitParameters({ codeOptions: { from: 'github.com' } }));
		assert.equal(code.found, true);
		assert.equal(code.code, '482913');
		assert.equal(code.link, 'https://github.com/login/device?code=482913');
		assert.equal(code.auth.verdict, 'pass');
		const [request] = api.take();
		assert.equal(request.path, `/v1/inboxes/${SIGNUPS.id}/code`);
		assert.deepEqual(request.query, { from: 'github.com', wait: '3' });
	});

	it('calls again until the code lands', async () => {
		api.state.codeOnCall = 2;
		const [code] = await output(waitParameters());
		assert.equal(code.found, true);
		assert.equal(api.take().length, 2);
	});

	it('says found false with what to do when nothing came in time', async () => {
		api.state.codeOnCall = 99;
		const [none] = await output(waitParameters({ waitSeconds: 0 }));
		assert.deepEqual(Object.keys(none), ['found', 'reason', 'message', 'next_action']);
		assert.equal(none.found, false);
		assert.equal(none.reason, 'no_code_yet');
		assert.match(none.next_action, /Call again/);
		assert.equal(api.take().length, 1);
	});

	it('names the held message when the code came in held mail', async () => {
		const [none] = await output(waitParameters({ inboxId: locator(SUPPORT.id) }));
		assert.equal(none.found, false);
		assert.equal(none.reason, 'code_held');
		assert.match(none.message_id, /^em_/);
		assert.match(none.next_action, /check its auth and safety verdicts/);
	});

	it('fails on any other refusal', async () => {
		await assert.rejects(run(waitParameters({ inboxId: locator('inb_gone') })).result, /No inbox with this id/);
	});
});

describe('inbox picker', () => {
	it('searches inboxes by address or display name', async () => {
		const context = loadOptionsContext({ baseUrl: api.baseUrl, apiKey: LIVE_KEY });
		const all = await node.methods.listSearch.searchInboxes.call(context);
		assert.deepEqual(all.results, [
			{ name: 'acme-support@blueping.dev (Acme Support)', value: SUPPORT.id },
			{ name: 'acme-signups@blueping.dev', value: SIGNUPS.id },
		]);
		const some = await node.methods.listSearch.searchInboxes.call(context, 'SUPPORT');
		assert.deepEqual(some.results.map((result) => result.value), [SUPPORT.id]);
	});
});
