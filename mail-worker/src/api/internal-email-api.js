import app from '../hono/hono';
import { email } from '../email/email';
import { createHttpEmailMessage } from '../email/http-message-adapter';

export const INTERNAL_EMAIL_PATH = '/internal/email/ingest';
export const RELAY_PROTOCOL = 'cloudmail-email-relay-v1';

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_SKEW_SECONDS = 300;
const replayCache = new Map();
const encoder = new TextEncoder();

function json(body, status = 200) {
	return Response.json(body, {
		status,
		headers: {
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff'
		}
	});
}

function readPositiveInteger(value, fallback) {
	const parsed = Number.parseInt(value, 10);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function decodeAddress(value, name) {
	if (!value) throw new RelayRequestError(`Missing ${name}`, 400);
	let decoded;
	try {
		decoded = decodeURIComponent(value);
	} catch {
		throw new RelayRequestError(`Invalid ${name}`, 400);
	}
	if (!decoded || /[\r\n]/.test(decoded)) throw new RelayRequestError(`Invalid ${name}`, 400);
	return decoded;
}

function parseSignature(value) {
	const match = /^v1=([a-f0-9]{64})$/i.exec(value || '');
	if (!match) throw new RelayRequestError('Invalid relay signature format', 401);
	return hexToBytes(match[1]);
}

function hexToBytes(value) {
	const bytes = new Uint8Array(value.length / 2);
	for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
	return bytes;
}

function bytesToHex(value) {
	return Array.from(value, byte => byte.toString(16).padStart(2, '0')).join('');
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
	const signature = await crypto.subtle.sign('HMAC', key, payload);
	return `v1=${bytesToHex(new Uint8Array(signature))}`;
}

async function verifySignature({ secret, signature, payload }) {
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['verify']
	);
	return crypto.subtle.verify('HMAC', key, signature, payload);
}

async function readBodyWithLimit(body, maxBytes) {
	if (!body) return new Uint8Array();
	const reader = body.getReader();
	const chunks = [];
	let length = 0;

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.byteLength;
		if (length > maxBytes) {
			await reader.cancel('Message exceeds relay size limit');
			throw new RelayRequestError('Message exceeds relay size limit', 413);
		}
		chunks.push(value);
	}

	const result = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return result;
}

function claimNonce(nonce, nowSeconds, maxSkewSeconds) {
	for (const [cachedNonce, expiresAt] of replayCache) {
		if (expiresAt < nowSeconds) replayCache.delete(cachedNonce);
	}
	if (replayCache.has(nonce)) throw new RelayRequestError('Relay request already processed', 409);
	replayCache.set(nonce, nowSeconds + maxSkewSeconds);
}

class RelayRequestError extends Error {
	constructor(message, status) {
		super(message);
		this.status = status;
	}
}

export async function processInternalEmailRequest(
	request,
	env,
	executionCtx,
	emailHandler = email,
	now = Date.now()
) {
	try {
		const secret = env.INTERNAL_EMAIL_SECRET;
		if (!secret) return json({ action: 'error', message: 'Relay secret is not configured' }, 503);

		const maxBytes = readPositiveInteger(env.INTERNAL_EMAIL_MAX_BYTES, DEFAULT_MAX_BYTES);
		const maxSkewSeconds = readPositiveInteger(
			env.INTERNAL_EMAIL_MAX_SKEW_SECONDS,
			DEFAULT_MAX_SKEW_SECONDS
		);
		const contentLength = Number.parseInt(request.headers.get('content-length') || '0', 10);
		if (Number.isFinite(contentLength) && contentLength > maxBytes) {
			throw new RelayRequestError('Message exceeds relay size limit', 413);
		}

		const timestampText = request.headers.get('x-cloudmail-timestamp') || '';
		const timestamp = Number(timestampText);
		const nowSeconds = Math.floor(now / 1000);
		if (!Number.isSafeInteger(timestamp)) throw new RelayRequestError('Invalid relay timestamp', 401);
		if (Math.abs(nowSeconds - timestamp) > maxSkewSeconds) {
			throw new RelayRequestError('Relay request timestamp is outside the allowed window', 401);
		}

		const nonce = request.headers.get('x-cloudmail-nonce') || '';
		if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
			throw new RelayRequestError('Invalid relay nonce', 401);
		}

		const from = decodeAddress(request.headers.get('x-cloudmail-from'), 'relay sender');
		const to = decodeAddress(request.headers.get('x-cloudmail-to'), 'relay recipient');
		const signature = parseSignature(request.headers.get('x-cloudmail-signature'));
		const rawBytes = await readBodyWithLimit(request.body, maxBytes);
		const payload = createSigningPayload({ timestamp: timestampText, nonce, from, to, rawBytes });

		if (!(await verifySignature({ secret, signature, payload }))) {
			throw new RelayRequestError('Relay signature verification failed', 401);
		}

		claimNonce(nonce, nowSeconds, maxSkewSeconds);
		const message = createHttpEmailMessage({ rawBytes, from, to });
		await emailHandler(message, env, executionCtx);
		return json(message.getRelayAction());
	} catch (error) {
		if (error instanceof RelayRequestError) {
			return json({ action: 'error', message: error.message }, error.status);
		}
		console.error('Internal email relay failed:', error);
		return json({ action: 'error', message: 'Internal email processing failed' }, 500);
	}
}

app.post(INTERNAL_EMAIL_PATH, (c) =>
	processInternalEmailRequest(c.req.raw, c.env, getExecutionContext(c))
);

function getExecutionContext(c) {
	try {
		return c.executionCtx;
	} catch {
		return {
			waitUntil() {},
			passThroughOnException() {}
		};
	}
}
