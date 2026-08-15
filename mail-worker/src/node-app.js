import fs from 'node:fs/promises';
import path from 'node:path';

import { Hono } from 'hono';

import apiApp from './hono/webs';
import { dbInit } from './init/init';
import kvObjService from './service/kv-obj-service';

const MIME_TYPES = new Map([
	['.css', 'text/css; charset=utf-8'],
	['.gif', 'image/gif'],
	['.html', 'text/html; charset=utf-8'],
	['.ico', 'image/x-icon'],
	['.jpeg', 'image/jpeg'],
	['.jpg', 'image/jpeg'],
	['.js', 'text/javascript; charset=utf-8'],
	['.json', 'application/json; charset=utf-8'],
	['.map', 'application/json; charset=utf-8'],
	['.png', 'image/png'],
	['.svg', 'image/svg+xml'],
	['.txt', 'text/plain; charset=utf-8'],
	['.webmanifest', 'application/manifest+json'],
	['.webp', 'image/webp'],
	['.woff', 'font/woff'],
	['.woff2', 'font/woff2']
]);

export function createNodeApplication(options) {
	const { env, staticDir } = options;
	const logger = options.logger || console;
	const app = new Hono();

	app.get('/healthz', async c => {
		try {
			const database = await env.db.prepare('SELECT 1 AS ok').first();
			return c.json({
				ok: Number(database?.ok) === 1,
				runtime: 'node',
				database: 'sqlite'
			});
		} catch (error) {
			logger.error('healthcheck_failed', error);
			return c.json({ ok: false, runtime: 'node', database: 'error' }, 503);
		}
	});

	const dispatchApi = async c => {
		const url = new URL(c.req.raw.url);
		url.pathname = url.pathname.replace(/^\/api(?=\/|$)/, '') || '/';
		const request = new Request(url, c.req.raw);
		return apiApp.fetch(request, env, createExecutionContext(logger));
	};

	app.all('/api', dispatchApi);
	app.all('/api/*', dispatchApi);

	const serveStoredObject = async c => {
		const key = c.req.path.substring(1);
		const localObject = await env.r2?.get?.(key);
		if (localObject) {
			const headers = new Headers();
			localObject.writeHttpMetadata?.(headers);
			return new Response(localObject.body, { headers });
		}
		const response = await kvObjService.toObjResp({ env }, key);
		return response || c.notFound();
	};
	app.get('/static/*', serveStoredObject);
	app.get('/attachments/*', serveStoredObject);

	app.get('*', async c => {
		const pathname = decodePathname(new URL(c.req.url).pathname);
		const requestedPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
		const direct = await readStaticFile(staticDir, requestedPath);
		if (direct) return toStaticResponse(c.req.method, direct);

		const fallback = await readStaticFile(staticDir, 'index.html');
		if (fallback) return toStaticResponse(c.req.method, fallback, 'no-cache');
		return c.text('Cloud Mail frontend is not built', 503);
	});

	return app;
}

export async function initializeLocalDatabase(env, logger = console) {
	const values = new Map();
	const context = {
		env,
		req: {
			param(name) {
				return name === 'secret' ? env.jwt_secret : '';
			}
		},
		set(key, value) {
			values.set(key, value);
		},
		get(key) {
			return values.get(key);
		},
		text(body, status = 200) {
			return new Response(body, { status });
		}
	};

	const response = await dbInit.init(context);
	if (response.status >= 400) {
		throw new Error(`database initialization failed with HTTP ${response.status}`);
	}
	logger.info('database_initialized');
}

function createExecutionContext(logger) {
	return {
		waitUntil(promise) {
			Promise.resolve(promise).catch(error => logger.error('background_task_failed', error));
		},
		passThroughOnException() {}
	};
}

async function readStaticFile(root, relativePath) {
	const normalizedRoot = path.resolve(root);
	const candidate = path.resolve(normalizedRoot, relativePath);
	if (candidate !== normalizedRoot && !candidate.startsWith(`${normalizedRoot}${path.sep}`)) {
		return null;
	}
	try {
		const stat = await fs.stat(candidate);
		if (!stat.isFile()) return null;
		return {
			body: await fs.readFile(candidate),
			contentType: MIME_TYPES.get(path.extname(candidate).toLowerCase()) || 'application/octet-stream'
		};
	} catch (error) {
		if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
		throw error;
	}
}

function toStaticResponse(method, file, cacheControl = 'public, max-age=3600') {
	return new Response(method === 'HEAD' ? null : file.body, {
		headers: {
			'Cache-Control': cacheControl,
			'Content-Type': file.contentType
		}
	});
}

function decodePathname(value) {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}
