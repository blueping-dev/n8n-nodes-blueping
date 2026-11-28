// The writing rules every public Blueping text follows, applied to what this package shows people:
// its README, and the names, descriptions and hints in the nodes. In the Blueping repository two more
// checks run, on words kept in its scripts folder: the founder's name (scripts/private-words.mjs) and
// the upstream provider's names (scripts/provider-words.mjs). Outside it, both are skipped.
// packages/zapier-blueping/test/helpers/copy-rules.mjs is the same file: change both together.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RULES = [
	[/[\u2014\u2013]/, 'an em or en dash'],
	[/\b(seamless|leverag\w*|unlock\w*|robust|delve|game-changer|cutting-edge|effortless\w*|powerful|supercharg\w*|elevat\w*)\b/i, 'a banned word'],
	[/\bin today's\b/i, '"in today\'s"'],
	[/\b(only|best|fastest|cheapest|everywhere|leading)\b|#1\b|every provider/i, 'an unsourced superlative'],
	[/\blicensed\b|(approved|allowed|endorsed|licensed) by apple|apple-approved|compliant with apple/i, 'a claim about Apple'],
	[/\p{Extended_Pictographic}/u, 'an emoji'],
];

// The upstream provider's names never appear in public text: one word, or two words in a row. Their
// SHA-256 digests stay in the repository, never in this package: a list of candidates is enough to
// find a name from its digest.
const digest = (text) => createHash('sha256').update(text).digest('hex');

function namedWord(text, names) {
	let previous = null;
	for (const [word] of text.toLowerCase().matchAll(/[a-z0-9]+/g)) {
		if (names.has(digest(word)) || (previous && names.has(digest(`${previous} ${word}`)))) return true;
		previous = word;
	}
	return false;
}

// Prose without code: fenced blocks and inline code may hold commands and JSON.
export const proseOf = (markdown) => markdown.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');

// One export of a file in the Blueping repository's scripts folder, or null outside the repository.
async function fromRepository(file, name) {
	const repoScript = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../scripts', file);
	if (!existsSync(repoScript)) return null;
	return (await import(pathToFileURL(repoScript).href))[name] ?? null;
}

/** The rule each text breaks, as "label: rule (excerpt)"; empty when all is well. */
export async function copyProblems(texts) {
	const privateName = await fromRepository('private-words.mjs', 'PRIVATE_WORDS');
	const providerNames = await fromRepository('provider-words.mjs', 'PROVIDER_DIGESTS');
	const problems = [];
	for (const [label, original] of texts) {
		// n8n's linter requires this exact sentence on every Return All toggle.
		const text = original.replace('Whether to return all results or only up to a given limit', '');
		for (const [pattern, rule] of RULES) {
			const match = text.match(pattern);
			if (match) problems.push(`${label}: ${rule} (${text.slice(Math.max(0, match.index - 40), match.index + 40)})`);
		}
		if (/!(?!\[)/.test(proseOf(text))) problems.push(`${label}: an exclamation mark`);
		if (providerNames && namedWord(text, providerNames)) problems.push(`${label}: a name that stays private`);
		if (privateName && text.match(privateName)) problems.push(`${label}: a private name`);
	}
	return problems;
}

export const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
