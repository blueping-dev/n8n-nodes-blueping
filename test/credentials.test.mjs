import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';

import { LIVE_KEY, OTHER_KEY, startFakeBlueping } from './helpers/fake-blueping.mjs';
import { resolveExpression } from './helpers/n8n-context.mjs';

const require = createRequire(import.meta.url);
const { BluepingApi } = require('../dist/credentials/BluepingApi.credentials.js');

let api;
before(async () => {
	api = await startFakeBlueping();
});
after(() => api.close());

const credential = new BluepingApi();

// What n8n does when someone clicks "Test" on the credential: the test request, with authenticate applied.
async function testCredential(values) {
	const { request } = credential.test;
	const base = resolveExpression(request.baseURL, values).replace(/\/+$/, '');
	const headers = Object.fromEntries(
		Object.entries(credential.authenticate.properties.headers).map(([name, template]) => [name, resolveExpression(template, values)]),
	);
	const response = await fetch(`${base}${request.url}`, { method: request.method, headers });
	return { status: response.status, body: await response.json() };
}

describe('Blueping API credential', () => {
	it('keeps the key in a password field and defaults to blueping.dev', () => {
		const [apiKey, baseUrl] = credential.properties;
		assert.equal(credential.name, 'bluepingApi');
		assert.equal(credential.documentationUrl, 'https://blueping.dev/docs/api');
		assert.equal(apiKey.name, 'apiKey');
		assert.equal(apiKey.typeOptions.password, true);
		assert.equal(apiKey.required, true);
		assert.equal(baseUrl.name, 'baseUrl');
		assert.equal(baseUrl.default, 'https://blueping.dev');
	});

	it('sends the key as a bearer token', () => {
		assert.equal(resolveExpression(credential.authenticate.properties.headers.Authorization, { apiKey: LIVE_KEY }), `Bearer ${LIVE_KEY}`);
	});

	it('passes the n8n credential test with a working key, on GET /v1/me/limits', async () => {
		for (const apiKey of [LIVE_KEY, OTHER_KEY]) {
			const { status, body } = await testCredential({ apiKey, baseUrl: api.baseUrl });
			assert.equal(status, 200);
			assert.equal(body.plan, 'free');
		}
		const paths = api.take().map((request) => `${request.method} ${request.path}`);
		assert.deepEqual(paths, ['GET /v1/me/limits', 'GET /v1/me/limits']);
	});

	it('fails the credential test with a wrong key', async () => {
		const { status, body } = await testCredential({ apiKey: 'bp_live_nope', baseUrl: `${api.baseUrl}/` });
		assert.equal(status, 401);
		assert.equal(body.error.code, 'unauthorized');
		assert.match(body.error.next_action, /POST https:\/\/blueping\.dev\/v1\/signup/);
	});
});
