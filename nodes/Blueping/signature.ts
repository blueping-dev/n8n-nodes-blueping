import { createHmac, timingSafeEqual } from 'crypto';

// Blueping signs each delivery attempt when it sends it, so a genuine event is never older than this.
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureCheck = { valid: true } | { valid: false; reason: string };

/**
 * Checks a Blueping-Signature header: "t=<unix seconds>,v1=<hex>". The signed message is
 * "<t>.<raw body>", hashed with HMAC-SHA256 and the webhook's own secret.
 */
export function verifySignature(
	rawBody: Buffer | string,
	header: string | undefined,
	secret: string,
	nowMs: number,
	toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS,
): SignatureCheck {
	if (!secret) {
		return {
			valid: false,
			reason:
				'This trigger has no signing secret for its webhook. Deactivate and activate the workflow to register it again.',
		};
	}
	if (!header) return { valid: false, reason: 'The Blueping-Signature header is missing.' };

	let timestamp: number | undefined;
	const candidates: string[] = [];
	for (const part of header.split(',')) {
		const separator = part.indexOf('=');
		if (separator === -1) continue;
		const name = part.slice(0, separator).trim();
		const value = part.slice(separator + 1).trim();
		if (name === 't' && /^\d+$/.test(value)) timestamp = Number(value);
		if (name === 'v1' && value) candidates.push(value.toLowerCase());
	}
	if (timestamp === undefined || candidates.length === 0) {
		return {
			valid: false,
			reason: 'The Blueping-Signature header must look like t=<unix seconds>,v1=<hex>.',
		};
	}

	const expected = createHmac('sha256', secret)
		.update(`${timestamp}.`)
		.update(rawBody)
		.digest('hex');
	if (!candidates.some((candidate) => sameText(candidate, expected))) {
		return { valid: false, reason: 'The signature does not match this body and secret.' };
	}
	const age = Math.floor(nowMs / 1000) - timestamp;
	if (Math.abs(age) > toleranceSeconds) {
		return {
			valid: false,
			reason: `The event was signed ${Math.abs(age)} seconds away from now, more than the ${toleranceSeconds} allowed. Check this server's clock.`,
		};
	}
	return { valid: true };
}

// Compares in constant time, so the time taken says nothing about how much of a guess was right.
function sameText(left: string, right: string): boolean {
	const a = Buffer.from(left, 'utf8');
	const b = Buffer.from(right, 'utf8');
	return a.length === b.length && timingSafeEqual(a, b);
}
