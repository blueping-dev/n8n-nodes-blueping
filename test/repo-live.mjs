// Runs both nodes and the credential against a real Blueping server: set BLUEPING_LIVE_BASE to its
// address, such as a local development server. It signs up a new agent (POST /v1/signup, no person
// needed), then goes through every operation with the echo address, which answers within seconds with a
// test code, and the trigger's whole life: subscribe, a signed delivery, unsubscribe. The deliveries
// reach a receiver on this machine, so the trigger part needs a server that delivers to local addresses.
// Run it with `npm run test:live`. It is not part of `npm test`, which needs no server.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

import { executeContext, hookContext, locator, webhookContext } from './helpers/n8n-context.mjs';

const base = (process.env.BLUEPING_LIVE_BASE ?? '').replace(/\/+$/, '');
if (!base) {
	console.log('skipped: set BLUEPING_LIVE_BASE to a Blueping server, such as http://localhost:8787');
	process.exit(0);
}
const require = createRequire(import.meta.url);
const { Blueping } = require('../dist/nodes/Blueping/Blueping.node.js');
const { BluepingTrigger } = require('../dist/nodes/Blueping/BluepingTrigger.node.js');
const { BluepingApi } = require('../dist/credentials/BluepingApi.credentials.js');

let passed = 0;
let failures = 0;
function check(label, ok, detail) {
	if (ok) {
		passed++;
		console.log(`  ok  ${label}`);
	} else {
		failures++;
		console.log(`  FAIL ${label}${detail === undefined ? '' : `\n       ${JSON.stringify(detail).slice(0, 600)}`}`);
	}
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(probe, tries = 120) {
	for (let i = 0; i < tries; i++) {
		const value = await probe();
		if (value) return value;
		await sleep(250);
	}
	return null;
}

// A receiver for the trigger's deliveries, as n8n's webhook URL would be.
const deliveries = [];
const receiver = createServer((request, response) => {
	const chunks = [];
	request.on('data', (chunk) => chunks.push(chunk));
	request.on('end', () => {
		deliveries.push({ headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
		response.writeHead(200).end('ok');
	});
});
await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
const hookUrl = `http://127.0.0.1:${receiver.address().port}/webhook`;

try {
	const username = `live-n8n-${randomBytes(4).toString('hex')}`;
	const signup = await fetch(`${base}/v1/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username }) });
	const agent = await signup.json();
	check('an agent signs up with no person', signup.status === 201 && agent.api_key && agent.inbox?.username === username, agent);
	const apiKey = agent.api_key;
	const node = new Blueping();
	const trigger = new BluepingTrigger();
	const output = async (parameters) => (await node.execute.call(executeContext({ baseUrl: base, apiKey, parameters, executionId: randomBytes(4).toString('hex') })))[0].map((item) => item.json);

	const credential = new BluepingApi();
	const tested = await fetch(`${base}${credential.test.request.url}`, { headers: { Authorization: `Bearer ${apiKey}` } });
	check('the credential test answers 200', tested.status === 200);

	const [same] = await output({ resource: 'inbox', operation: 'create', username, additionalFields: {} });
	check('Inbox: Create returns the inbox the agent already has', same.id === agent.inbox.id, same);
	let refusal = null;
	try {
		await output({ resource: 'inbox', operation: 'create', username: `${username}-2`, additionalFields: {} });
	} catch (error) {
		refusal = error;
	}
	check("a refusal shows Blueping's words and the next step", /Next: /.test(refusal?.description ?? '') && /Code: inbox_limit_reached/.test(refusal?.description ?? ''), refusal?.message);
	const inboxes = await output({ resource: 'inbox', operation: 'getAll', returnAll: true, filters: {} });
	check('Inbox: Get Many lists it', inboxes.some((inbox) => inbox.id === agent.inbox.id));

	const hooks = workflowHooks();
	function workflowHooks() {
		return hookContext({ baseUrl: base, apiKey, webhookUrl: hookUrl });
	}
	let subscribed = false;
	try {
		subscribed = await trigger.webhookMethods.default.create.call(hooks);
	} catch (error) {
		console.log(`  (trigger skipped: ${error.message})`);
	}
	if (subscribed) check('the trigger subscribes its URL', (await trigger.webhookMethods.default.checkExists.call(hooks)) === true);

	const [sent] = await output({ resource: 'message', operation: 'send', inboxId: locator(agent.inbox.address), to: 'echo@blueping.dev', subject: 'Live check', text: 'Hello from the n8n live check.', sendOptions: {} });
	check('Message: Send, from the inbox found by its address', sent.status === 'sent' && sent.inbox_id === agent.inbox.id, sent);

	const [code] = await output({ resource: 'message', operation: 'waitForCode', inboxId: locator(agent.inbox.id), waitSeconds: 30, codeOptions: { from: 'echo@blueping.dev' } });
	check('Message: Wait for Code reads the echo code', code.found === true && /^\d{6}$/.test(code.code ?? ''), code);

	if (subscribed) {
		const delivery = await until(() => deliveries.find((item) => JSON.parse(item.body).type === 'email.received'));
		check('a signed email.received delivery arrives', Boolean(delivery));
		if (delivery) {
			const answer = await trigger.webhook.call(webhookContext({ rawBody: delivery.body, headers: delivery.headers, staticData: hooks.staticData }));
			const item = answer.workflowData?.[0]?.[0]?.json;
			check('the trigger checks the signature and gives the email', item?.id === code.message_id && item.code === code.code && item.inbox_address === agent.inbox.address, item);
		}
	}

	const listed = await output({ resource: 'message', operation: 'getAll', inboxId: locator(agent.inbox.id), returnAll: true, simplify: true, filters: {} });
	check('Message: Get Many lists the echo and the send', listed.some((item) => item.id === code.message_id) && listed.some((item) => item.id === sent.id), listed.map((item) => item.id));
	const [whole] = await output({ resource: 'message', operation: 'get', messageId: code.message_id, simplify: false });
	check('Message: Get reads it whole', /Your test code is \d{6}/.test(whole.text ?? ''), whole.text);
	const [replied] = await output({ resource: 'message', operation: 'reply', messageId: code.message_id, text: 'Thanks, echo.', replyOptions: {} });
	check('Message: Reply answers in the thread', replied.status === 'sent' && replied.thread_id === code.thread_id, replied);
	const [none] = await output({ resource: 'message', operation: 'waitForCode', inboxId: locator(agent.inbox.id), waitSeconds: 0, codeOptions: { from: 'nobody.example' } });
	check('Message: Wait for Code says found false with the next step', none.found === false && none.reason === 'no_code_yet' && Boolean(none.next_action), none);

	if (subscribed) {
		check('the trigger removes its webhook', (await trigger.webhookMethods.default.delete.call(hooks)) === true);
		const left = await (await fetch(`${base}/v1/webhooks`, { headers: { Authorization: `Bearer ${apiKey}` } })).json();
		check('no webhook is left', Array.isArray(left.data) && left.data.length === 0, left);
	}
} catch (error) {
	failures++;
	console.log(`  FAIL ${error.stack ?? error}`);
} finally {
	receiver.close();
}
console.log(`n8n live: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
