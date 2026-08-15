import assert from 'node:assert/strict';
import test from 'node:test';
import { applyRelayAction, relayEmail, signRelayRequest } from '../src/index.js';

test('signRelayRequest is deterministic and body-sensitive', async () => {
	const base = {
		secret: 'integration-test-secret',
		timestamp: '1786752000',
		nonce: '00000000-0000-4000-8000-000000000000',
		from: 'sender@example.com',
		to: 'inbox@example.com',
		rawBytes: new TextEncoder().encode('Subject: signed\r\n\r\nbody')
	};
	const first = await signRelayRequest(base);
	const second = await signRelayRequest(base);
	const changed = await signRelayRequest({ ...base, rawBytes: new TextEncoder().encode('changed') });

	assert.equal(first, 'v1=16a051247cfaeedb7fff4cdedbc29eb6b3f9219007e83c6deee98370a3cd8aa8');
	assert.equal(first, second);
	assert.notEqual(first, changed);
});

test('applyRelayAction supports accept, reject, and forward', async () => {
	const calls = [];
	const message = {
		setReject: reason => calls.push(['reject', reason]),
		forward: async (to, headers) => calls.push(['forward', to, headers?.get('x-test')])
	};

	await applyRelayAction(message, { action: 'accept' });
	await applyRelayAction(message, { action: 'reject', reason: 'blocked' });
	await applyRelayAction(message, {
		action: 'forward',
		recipients: [{ to: 'next@example.com', headers: { 'x-test': 'yes' } }]
	});

	assert.deepEqual(calls, [
		['reject', 'blocked'],
		['forward', 'next@example.com', 'yes']
	]);
});

test('relayEmail sends raw MIME and applies the signed server action', async t => {
	const originalFetch = globalThis.fetch;
	const forwards = [];
	const raw = new TextEncoder().encode('From: sender@example.com\r\n\r\nhello');
	t.after(() => {
		globalThis.fetch = originalFetch;
	});
	globalThis.fetch = async (url, init) => {
		assert.equal(url, 'https://mail.example.com/api/internal/email/ingest');
		assert.equal(init.method, 'POST');
		assert.equal(init.headers['content-type'], 'message/rfc822');
		assert.equal(decodeURIComponent(init.headers['x-cloudmail-from']), 'sender@example.com');
		assert.equal(decodeURIComponent(init.headers['x-cloudmail-to']), 'inbox@example.com');
		assert.match(init.headers['x-cloudmail-signature'], /^v1=[a-f0-9]{64}$/);
		assert.deepEqual(new Uint8Array(init.body), raw);
		return Response.json({
			action: 'forward',
			recipients: [{ to: 'archive@example.com' }]
		});
	};

	await relayEmail(
		{
			from: 'sender@example.com',
			to: 'inbox@example.com',
			rawSize: raw.byteLength,
			raw: new Blob([raw]).stream(),
			forward: async to => forwards.push(to)
		},
		{
			INTERNAL_EMAIL_INGEST_URL: 'https://mail.example.com/api/internal/email/ingest',
			INTERNAL_EMAIL_SECRET: 'integration-test-secret'
		}
	);

	assert.deepEqual(forwards, ['archive@example.com']);
});
