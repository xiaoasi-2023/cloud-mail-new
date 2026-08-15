import { beforeEach, describe, expect, it } from 'vitest';
import { createHttpEmailMessage } from '../src/email/http-message-adapter';
import {
	createSigningPayload,
	processInternalEmailRequest,
	signRelayRequest
} from '../src/api/internal-email-api';

const encoder = new TextEncoder();
const secret = 'integration-test-secret';
let nonceCounter = 0;

async function signedRequest(raw, overrides = {}) {
	const rawBytes = encoder.encode(raw);
	const timestamp = String(overrides.timestamp || 1786752000);
	const nonce = overrides.nonce || `00000000-0000-4000-8000-${String(++nonceCounter).padStart(12, '0')}`;
	const from = overrides.from || 'sender@example.com';
	const to = overrides.to || 'inbox@example.com';
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const payload = createSigningPayload({ timestamp, nonce, from, to, rawBytes });
	const signature = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, payload)))
		.map(byte => byte.toString(16).padStart(2, '0'))
		.join('');

	return new Request('https://mail.example.com/api/internal/email/ingest', {
		method: 'POST',
		headers: {
			'content-type': 'message/rfc822',
			'x-cloudmail-timestamp': timestamp,
			'x-cloudmail-nonce': nonce,
			'x-cloudmail-from': encodeURIComponent(from),
			'x-cloudmail-to': encodeURIComponent(to),
			'x-cloudmail-signature': `v1=${signature}`
		},
		body: rawBytes
	});
}

beforeEach(() => {
	nonceCounter += 100;
});

describe('HTTP email message adapter', () => {
	it('preserves envelope, raw MIME headers, rejection, and forwarding', async () => {
		const raw = encoder.encode('Subject: Test\r\nX-Trace: abc\r\n\r\nbody');
		const message = createHttpEmailMessage({
			rawBytes: raw,
			from: 'sender@example.com',
			to: 'inbox@example.com'
		});

		expect(message.from).toBe('sender@example.com');
		expect(message.to).toBe('inbox@example.com');
		expect(message.rawSize).toBe(raw.byteLength);
		expect(message.headers.get('subject')).toBe('Test');
		expect(await new Response(message.raw).text()).toContain('\r\n\r\nbody');

		await message.forward('next@example.com');
		expect(message.getRelayAction()).toEqual({
			action: 'forward',
			recipients: [{ to: 'next@example.com', headers: undefined }]
		});
		message.setReject('blocked');
		expect(message.getRelayAction()).toEqual({ action: 'reject', reason: 'blocked' });
	});
});

describe('internal email relay endpoint', () => {
	it('exports a deterministic signing helper', async () => {
		const parameters = {
			secret,
			timestamp: '1786752000',
			nonce: '00000000-0000-4000-8000-000000000000',
			from: 'sender@example.com',
			to: 'inbox@example.com',
			rawBytes: encoder.encode('Subject: signed\r\n\r\nbody')
		};
		expect(await signRelayRequest(parameters)).toBe(
			'v1=16a051247cfaeedb7fff4cdedbc29eb6b3f9219007e83c6deee98370a3cd8aa8'
		);
		expect(await signRelayRequest(parameters)).toBe(await signRelayRequest(parameters));
	});

	it('verifies a signed request and returns the captured action', async () => {
		const request = await signedRequest('From: sender@example.com\r\n\r\nhello');
		const response = await processInternalEmailRequest(
			request,
			{ INTERNAL_EMAIL_SECRET: secret },
			{},
			async message => message.forward('archive@example.com'),
			1786752000 * 1000
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			action: 'forward',
			recipients: [{ to: 'archive@example.com', headers: undefined }]
		});
	});

	it('rejects a stale timestamp and a modified signature', async () => {
		const stale = await signedRequest('Subject: stale\r\n\r\nbody', { timestamp: 1786751000 });
		const staleResponse = await processInternalEmailRequest(
			stale,
			{ INTERNAL_EMAIL_SECRET: secret },
			{},
			async () => {},
			1786752000 * 1000
		);
		expect(staleResponse.status).toBe(401);

		const tampered = await signedRequest('Subject: signed\r\n\r\nbody');
		const headers = new Headers(tampered.headers);
		headers.set('x-cloudmail-to', encodeURIComponent('other@example.com'));
		const tamperedResponse = await processInternalEmailRequest(
			new Request(tampered.url, { method: 'POST', headers, body: await tampered.arrayBuffer() }),
			{ INTERNAL_EMAIL_SECRET: secret },
			{},
			async () => {},
			1786752000 * 1000
		);
		expect(tamperedResponse.status).toBe(401);
	});

	it('rejects replayed nonces and oversized messages', async () => {
		const request = await signedRequest('Subject: replay\r\n\r\nbody');
		const first = await processInternalEmailRequest(
			request.clone(),
			{ INTERNAL_EMAIL_SECRET: secret },
			{},
			async () => {},
			1786752000 * 1000
		);
		const replay = await processInternalEmailRequest(
			request,
			{ INTERNAL_EMAIL_SECRET: secret },
			{},
			async () => {},
			1786752000 * 1000
		);
		expect(first.status).toBe(200);
		expect(replay.status).toBe(409);

		const oversized = await signedRequest('123456789');
		const sizeResponse = await processInternalEmailRequest(
			oversized,
			{ INTERNAL_EMAIL_SECRET: secret, INTERNAL_EMAIL_MAX_BYTES: '8' },
			{},
			async () => {},
			1786752000 * 1000
		);
		expect(sizeResponse.status).toBe(413);
	});
});
