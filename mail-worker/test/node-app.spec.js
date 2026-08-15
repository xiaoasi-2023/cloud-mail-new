import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createNodeApplication } from '../src/node-app';
import { createD1CompatDatabase } from '../src/runtime/local/d1-compat';
import { createLocalKvNamespace } from '../src/runtime/local/kv-compat';
import { createLocalObjectStorage } from '../src/runtime/local/object-storage';

const temporaryDirectories = [];
const databases = [];

async function createFixture() {
	const root = await mkdtemp(path.join(tmpdir(), 'cloudmail-node-app-'));
	temporaryDirectories.push(root);
	const staticDir = path.join(root, 'dist');
	await mkdir(path.join(staticDir, 'assets'), { recursive: true });
	await writeFile(path.join(staticDir, 'index.html'), '<div id="app">Cloud Mail</div>');
	await writeFile(path.join(staticDir, 'assets', 'app.js'), 'console.log("ready")');

	const db = createD1CompatDatabase({ path: path.join(root, 'mail.sqlite') });
	databases.push(db);
	const kv = createLocalKvNamespace({ rootDir: path.join(root, 'kv') });
	const r2 = createLocalObjectStorage({ rootDir: path.join(root, 'objects') });
	const env = {
		db,
		kv,
		r2,
		admin: 'admin@example.com',
		domain: ['example.com'],
		jwt_secret: 'test-secret',
		INTERNAL_EMAIL_SECRET: 'relay-secret'
	};
	return {
		app: createNodeApplication({ env, staticDir, logger: { error() {} } }),
		r2
	};
}

afterEach(async () => {
	await Promise.all(databases.splice(0).map(database => database.close()));
	await Promise.all(temporaryDirectories.splice(0).map(directory =>
		rm(directory, { recursive: true, force: true })
	));
});

describe('Node HTTP application', () => {
	it('serves health, the SPA fallback and built assets', async () => {
		const { app } = await createFixture();

		const health = await app.request('/healthz');
		expect(health.status).toBe(200);
		expect(await health.json()).toMatchObject({ ok: true, runtime: 'node', database: 'sqlite' });

		const root = await app.request('/');
		expect(root.status).toBe(200);
		expect(await root.text()).toContain('Cloud Mail');

		const asset = await app.request('/assets/app.js');
		expect(asset.status).toBe(200);
		expect(asset.headers.get('content-type')).toContain('text/javascript');
	});

	it('serves local object storage through legacy relative attachment paths', async () => {
		const { app, r2 } = await createFixture();
		await r2.put('attachments/code.txt', 'attachment-content', {
			httpMetadata: { contentType: 'text/plain' }
		});

		const response = await app.request('/attachments/code.txt');
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/plain');
		expect(await response.text()).toBe('attachment-content');
	});
});
