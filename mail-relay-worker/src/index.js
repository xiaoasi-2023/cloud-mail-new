const RELAY_PROTOCOL = 'cloudmail-email-relay-v1';
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const encoder = new TextEncoder();

function readPositiveInteger(value, fallback) {
	const parsed = Number.parseInt(value, 10);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function concatBytes(...parts) {
	const size = parts.reduce((total, part) => total + part.byteLength, 0);
	const result = new Uint8Array(size);
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.byteLength;
	}
	return result;
}

function toHex(bytes) {
	return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function createSigningPayload({ timestamp, nonce, from, to, rawBytes }) {
	const prefix = encoder.encode(`${RELAY_PROTOCOL}\n${timestamp}\n${nonce}\n${from}\n${to}\n`);
	return concatBytes(prefix, rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes));
}

export async function signRelayRequest({ secret, timestamp, nonce, from, to, rawBytes }) {
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const payload = createSigningPayload({ timestamp, nonce, from, to, rawBytes });
	return `v1=${toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, payload)))}`;
}

async function readRawMessage(message, maxBytes) {
	if (message.rawSize > maxBytes) throw new Error('Message exceeds relay size limit');
	const reader = message.raw.getReader();
	const chunks = [];
	let length = 0;

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.byteLength;
		if (length > maxBytes) {
			await reader.cancel('Message exceeds relay size limit');
			throw new Error('Message exceeds relay size limit');
		}
		chunks.push(value);
	}

	const rawBytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		rawBytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return rawBytes;
}

function normalizeForwardRecipients(value) {
	if (!Array.isArray(value) || value.length === 0) throw new Error('Missing forward recipients');
	return value.map(item => {
		if (typeof item === 'string') return { to: item };
		if (item && typeof item.to === 'string') return item;
		throw new Error('Invalid forward recipient');
	});
}

export async function applyRelayAction(message, result) {
	switch (result?.action) {
		case 'accept':
			return;
		case 'reject':
			message.setReject(String(result.reason || 'Message rejected'));
			return;
		case 'forward': {
			const recipients = normalizeForwardRecipients(result.recipients);
			const outcomes = await Promise.allSettled(
				recipients.map(recipient =>
					message.forward(recipient.to, recipient.headers ? new Headers(recipient.headers) : undefined)
				)
			);
			for (const outcome of outcomes) {
				if (outcome.status === 'rejected') console.error('Email forward failed:', outcome.reason);
			}
			return;
		}
		default:
			throw new Error('Invalid relay action');
	}
}

export async function relayEmail(message, env) {
	if (!env.INTERNAL_EMAIL_INGEST_URL) throw new Error('INTERNAL_EMAIL_INGEST_URL is required');
	if (!env.INTERNAL_EMAIL_SECRET) throw new Error('INTERNAL_EMAIL_SECRET is required');

	const maxBytes = readPositiveInteger(env.INTERNAL_EMAIL_MAX_BYTES, DEFAULT_MAX_BYTES);
	const timeoutMs = readPositiveInteger(env.INTERNAL_EMAIL_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
	const rawBytes = await readRawMessage(message, maxBytes);
	const timestamp = String(Math.floor(Date.now() / 1000));
	const nonce = crypto.randomUUID();
	const signature = await signRelayRequest({
		secret: env.INTERNAL_EMAIL_SECRET,
		timestamp,
		nonce,
		from: message.from,
		to: message.to,
		rawBytes
	});
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort('CloudMail relay timeout'), timeoutMs);

	try {
		const response = await fetch(env.INTERNAL_EMAIL_INGEST_URL, {
			method: 'POST',
			headers: {
				'content-type': 'message/rfc822',
				'x-cloudmail-timestamp': timestamp,
				'x-cloudmail-nonce': nonce,
				'x-cloudmail-from': encodeURIComponent(message.from),
				'x-cloudmail-to': encodeURIComponent(message.to),
				'x-cloudmail-signature': signature
			},
			body: rawBytes,
			signal: controller.signal
		});
		const result = await response.json().catch(() => null);
		if (!response.ok) {
			throw new Error(`CloudMail relay returned ${response.status}: ${result?.message || 'unknown error'}`);
		}
		await applyRelayAction(message, result);
	} finally {
		clearTimeout(timeout);
	}
}

export default {
	email: relayEmail
};
