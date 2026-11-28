import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { copyProblems, packageRoot } from './helpers/copy-rules.mjs';

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
const read = (path) => readFileSync(join(packageRoot, path), 'utf8');

// The words a node shows people: labels, descriptions, hints, and the names of options.
function shownTexts(value, label, found = []) {
	if (Array.isArray(value)) value.forEach((item, index) => shownTexts(item, `${label}[${index}]`, found));
	else if (value && typeof value === 'object') {
		for (const [key, child] of Object.entries(value)) {
			const shown = ['displayName', 'description', 'placeholder', 'hint', 'action'].includes(key) || (key === 'name' && 'value' in value);
			if (shown && typeof child === 'string') found.push([`${label}.${key}`, child]);
			else shownTexts(child, `${label}.${key}`, found);
		}
	}
	return found;
}

describe('package', () => {
	it('follows the n8n community package conventions', () => {
		assert.equal(pkg.name, 'n8n-nodes-blueping');
		assert.equal(pkg.version, '1.0.0');
		assert.equal(pkg.license, 'MIT');
		assert.ok(pkg.keywords.includes('n8n-community-node-package'));
		assert.deepEqual(pkg.author, { name: 'Blueping', email: 'hello@blueping.dev' });
		assert.equal(pkg.dependencies, undefined, 'n8n verifies nodes without runtime dependencies');
		assert.deepEqual(pkg.peerDependencies, { 'n8n-workflow': '*' });
		assert.equal(pkg.n8n.n8nNodesApiVersion, 1);
		assert.equal(pkg.n8n.strict, true);
		assert.match(pkg.devDependencies['@n8n/node-cli'], /^\^?0\.(2[3-9]|[3-9]\d)\.|^\^?[1-9]/, '@n8n/node-cli 0.23.0 or later publishes with provenance');
	});

	it('registers built files that exist, with their icons and codex files', () => {
		for (const file of [...pkg.n8n.nodes, ...pkg.n8n.credentials]) {
			assert.ok(existsSync(join(packageRoot, file)), file);
			// n8n's loader instantiates the export named after the file: Blueping.node.js exports Blueping.
			const className = file.split('/').pop().replace(/\.(node|credentials)\.js$/, '');
			const Loaded = require(join(packageRoot, file))[className];
			assert.equal(typeof Loaded, 'function', `${file} exports ${className}`);
			const instance = new Loaded();
			const icon = (instance.description ?? instance).icon;
			for (const path of Object.values(icon)) {
				assert.ok(existsSync(join(packageRoot, dirname(file), path.replace(/^file:/, ''))), `${file} icon ${path}`);
			}
			if (file.endsWith('.node.js')) assert.ok(existsSync(join(packageRoot, file.replace(/\.js$/, '.json'))), `${file} codex`);
		}
	});

	it('ships the build, the README and the license, and nothing else', () => {
		const [packed] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: packageRoot, encoding: 'utf8' }));
		const files = packed.files.map((file) => file.path);
		for (const file of files) assert.match(file, /^(dist\/|package\.json$|README\.md$|LICENSE$)/, file);
		assert.ok(files.includes('README.md'));
		assert.ok(files.includes('LICENSE'));
		assert.ok(!files.some((file) => file.endsWith('.tsbuildinfo')));
		assert.match(read('LICENSE'), /^MIT License\n\nCopyright \(c\) 2026 Blueping\n/);
	});

	it('has parameters n8n resolves for every operation, with defaults that need no fixing', () => {
		const { NodeHelpers } = require('n8n-workflow');
		const { Blueping } = require('../dist/nodes/Blueping/Blueping.node.js');
		const { BluepingTrigger } = require('../dist/nodes/Blueping/BluepingTrigger.node.js');
		const issuesOf = (description, parameters) => {
			const node = { id: 'n', name: description.defaults.name, type: `n8n-nodes-blueping.${description.name}`, typeVersion: 1, position: [0, 0], parameters };
			const resolved = NodeHelpers.getNodeParameters(description.properties, parameters, true, false, node, description);
			return NodeHelpers.getNodeParametersIssues(description.properties, { ...node, parameters: resolved }, description)?.parameters ?? {};
		};
		const node = new Blueping().description;
		const operations = node.properties.filter((property) => property.name === 'operation');
		for (const property of operations) {
			for (const option of property.options) {
				const resource = property.displayOptions.show.resource[0];
				const issues = issuesOf(node, { resource, operation: option.value });
				// Only the fields a person must fill in are flagged on a new node.
				for (const name of Object.keys(issues)) assert.ok(['inboxId', 'to', 'subject', 'messageId'].includes(name), `${resource}:${option.value} ${name}`);
			}
		}
		assert.deepEqual(issuesOf(new BluepingTrigger().description, {}), {});
	});

	it('keeps the example workflow importable, with parameters the nodes know', () => {
		const { Blueping } = require('../dist/nodes/Blueping/Blueping.node.js');
		const workflow = JSON.parse(read('examples/answer-new-email.json'));
		const types = workflow.nodes.map((node) => node.type);
		assert.deepEqual(types, ['n8n-nodes-blueping.bluepingTrigger', 'n8n-nodes-blueping.blueping']);
		assert.ok(workflow.connections['Blueping Trigger']);
		const names = new Set(new Blueping().description.properties.map((property) => property.name));
		for (const name of Object.keys(workflow.nodes[1].parameters)) assert.ok(names.has(name), name);
		assert.equal(workflow.nodes[1].parameters.operation, 'reply');
	});
});

describe('public text', () => {
	it('follows the Blueping writing rules', async () => {
		const { Blueping } = require('../dist/nodes/Blueping/Blueping.node.js');
		const { BluepingTrigger } = require('../dist/nodes/Blueping/BluepingTrigger.node.js');
		const { BluepingApi } = require('../dist/credentials/BluepingApi.credentials.js');
		const texts = [
			['README.md', read('README.md')],
			['CHANGELOG.md', read('CHANGELOG.md')],
			['package.json description', pkg.description],
			...shownTexts(new Blueping().description, 'Blueping'),
			...shownTexts(new BluepingTrigger().description, 'BluepingTrigger'),
			...shownTexts(new BluepingApi().properties, 'BluepingApi'),
		];
		assert.ok(texts.length > 60);
		assert.deepEqual(await copyProblems(texts), []);
	});

	it('speaks of email only: no phone, text message or chat words are left', () => {
		const { Blueping } = require('../dist/nodes/Blueping/Blueping.node.js');
		const { BluepingTrigger } = require('../dist/nodes/Blueping/BluepingTrigger.node.js');
		const texts = [
			['README.md', read('README.md')],
			['package.json', JSON.stringify(pkg)],
			...shownTexts(new Blueping().description, 'Blueping'),
			...shownTexts(new BluepingTrigger().description, 'BluepingTrigger'),
		];
		const phone = /\b(sms|imessage|rcs|telegram|slack|phone|typing|reaction|tapback|magic number|contact)s?\b/i;
		assert.deepEqual(texts.filter(([, text]) => phone.test(text)).map(([label, text]) => `${label}: ${text.match(phone)[0]}`), []);
	});
});
