// @vitest-environment node
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import LocalKVNamespace, { createLocalKvNamespace } from '../src/runtime/local/kv-compat.js';
import LocalObjectStorage, { createLocalObjectStorage } from '../src/runtime/local/object-storage.js';

const temporaryDirectories = [];

async function temporaryDirectory(name) {
	const directory = await mkdtemp(path.join(tmpdir(), `${name}-`));
	temporaryDirectories.push(directory);
	return directory;
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('LocalKVNamespace', () => {
	it('persists text, JSON, ArrayBuffer values, and metadata across instances', async () => {
		const directory = await temporaryDirectory('cloudmail-kv');
		const kv = createLocalKvNamespace({ rootDir: directory, logger: { debug() {} } });
		await kv.put('plain', 'hello');
		await kv.put('json', JSON.stringify({ code: 123456 }), { metadata: { source: 'mail' } });
		await kv.put('binary', new Uint8Array([0, 1, 254, 255]));

		const reopened = new LocalKVNamespace(directory);
		expect(await reopened.get('plain')).toBe('hello');
		expect(await reopened.get('json', { type: 'json' })).toEqual({ code: 123456 });
		expect([...new Uint8Array(await reopened.get('binary', { type: 'arrayBuffer' }))]).toEqual([0, 1, 254, 255]);
		expect(await reopened.getWithMetadata('json', { type: 'json' })).toEqual({
			value: { code: 123456 },
			metadata: { source: 'mail' }
		});
	});

	it('expires TTL values and removes them from list results', async () => {
		let now = Date.parse('2026-08-15T00:00:00Z');
		const directory = await temporaryDirectory('cloudmail-kv-ttl');
		const kv = new LocalKVNamespace(directory, { now: () => now });
		await kv.put('session:live', 'token', { expirationTtl: 60, metadata: { userId: 7 } });
		expect(await kv.get('session:live')).toBe('token');

		now += 61_000;
		expect(await kv.get('session:live')).toBeNull();
		expect(await kv.getWithMetadata('session:live')).toEqual({ value: null, metadata: null });
		expect((await kv.list({ prefix: 'session:' })).keys).toEqual([]);
	});

	it('lists by prefix with stable cursor pagination and deletes keys', async () => {
		const directory = await temporaryDirectory('cloudmail-kv-list');
		const kv = new LocalKVNamespace(directory);
		await kv.put('mail:c', '3');
		await kv.put('mail:a', '1', { metadata: { order: 1 } });
		await kv.put('mail:b', '2');
		await kv.put('other:a', 'x');

		const first = await kv.list({ prefix: 'mail:', limit: 2 });
		expect(first.keys.map((entry) => entry.name)).toEqual(['mail:a', 'mail:b']);
		expect(first.keys[0].metadata).toEqual({ order: 1 });
		expect(first.list_complete).toBe(false);
		expect(first.cursor).not.toBe('');

		const second = await kv.list({ prefix: 'mail:', cursor: first.cursor, limit: 2 });
		expect(second.keys.map((entry) => entry.name)).toEqual(['mail:c']);
		expect(second.list_complete).toBe(true);

		await kv.delete('mail:c');
		expect(await kv.get('mail:c')).toBeNull();
	});

	it('stores key names only in hashed metadata and value filenames', async () => {
		const directory = await temporaryDirectory('cloudmail-kv-safe');
		const kv = new LocalKVNamespace(directory);
		await kv.put('../unsafe/path', 'contained');
		const valueFiles = await readdir(path.join(directory, 'values'));
		const metadataFiles = await readdir(path.join(directory, 'metadata'));
		expect(valueFiles).toHaveLength(1);
		expect(metadataFiles).toHaveLength(1);
		expect(valueFiles[0]).toMatch(/^[a-f0-9]{64}\.bin$/);
		expect(JSON.parse(await readFile(path.join(directory, 'metadata', metadataFiles[0]), 'utf8')).key).toBe('../unsafe/path');
	});
});

describe('LocalObjectStorage', () => {
	it('persists an R2-compatible body and HTTP metadata', async () => {
		const directory = await temporaryDirectory('cloudmail-objects');
		const storage = createLocalObjectStorage({ rootDir: directory, logger: { debug() {} } });
		const uploaded = await storage.put('attachments/code.txt', 'verification: 654321', {
			httpMetadata: {
				contentType: 'text/plain; charset=utf-8',
				contentDisposition: 'attachment; filename="code.txt"',
				cacheControl: 'private, max-age=60'
			},
			customMetadata: { emailId: '42' }
		});
		expect(uploaded.size).toBe(20);
		expect(uploaded.etag).toMatch(/^[a-f0-9]{32}$/);

		const reopened = new LocalObjectStorage(directory);
		const object = await reopened.get('attachments/code.txt');
		expect(object.httpMetadata.contentType).toBe('text/plain; charset=utf-8');
		expect(object.httpMetadata.contentDisposition).toContain('code.txt');
		expect(object.customMetadata).toEqual({ emailId: '42' });
		expect(await object.text()).toBe('verification: 654321');
		expect([...new Uint8Array(await object.arrayBuffer())]).toEqual([...new TextEncoder().encode('verification: 654321')]);

		const response = new Response(object.body, {
			headers: { 'Content-Type': object.httpMetadata.contentType }
		});
		expect(await response.text()).toBe('verification: 654321');
	});

	it('supports binary values and single or batch deletion', async () => {
		const directory = await temporaryDirectory('cloudmail-objects-delete');
		const storage = new LocalObjectStorage(directory);
		await storage.put('one.bin', new Uint8Array([1, 2, 3]));
		await storage.put('two.bin', new Uint8Array([4, 5, 6]));
		expect([...new Uint8Array(await (await storage.get('one.bin')).arrayBuffer())]).toEqual([1, 2, 3]);

		await storage.delete('one.bin');
		expect(await storage.get('one.bin')).toBeNull();
		await storage.delete(['two.bin', 'missing.bin']);
		expect(await storage.get('two.bin')).toBeNull();
	});
});
