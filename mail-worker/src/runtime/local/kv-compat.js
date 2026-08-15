import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_LIST_LIMIT = 1000;

function resolveDirectory(input) {
	const directory = typeof input === 'string' ? input : input?.directory ?? input?.rootDir;
	if (!directory) {
		throw new TypeError('A storage directory is required');
	}
	return path.resolve(directory);
}

function digestKey(key) {
	return createHash('sha256').update(key).digest('hex');
}

function normalizeType(options) {
	const type = typeof options === 'string' ? options : options?.type ?? 'text';
	if (!['text', 'json', 'arrayBuffer'].includes(type)) {
		throw new TypeError(`Unsupported KV value type: ${type}`);
	}
	return type;
}

async function toBuffer(value) {
	if (typeof value === 'string') return Buffer.from(value);
	if (value instanceof ArrayBuffer) return Buffer.from(value);
	if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	if (typeof Blob !== 'undefined' && value instanceof Blob) return Buffer.from(await value.arrayBuffer());
	if (value?.getReader) {
		const chunks = [];
		const reader = value.getReader();
		for (;;) {
			const { done, value: chunk } = await reader.read();
			if (done) break;
			chunks.push(Buffer.from(chunk));
		}
		return Buffer.concat(chunks);
	}
	throw new TypeError('KV values must be strings, ArrayBuffers, ArrayBuffer views, Blobs, or ReadableStreams');
}

function toArrayBuffer(buffer) {
	return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function encodeCursor(name) {
	return Buffer.from(name).toString('base64url');
}

function decodeCursor(cursor) {
	if (!cursor) return null;
	try {
		return Buffer.from(cursor, 'base64url').toString();
	} catch {
		return null;
	}
}

export class LocalKVNamespace {
	constructor(directory, options = {}) {
		this.directory = resolveDirectory(directory);
		this.valuesDirectory = path.join(this.directory, 'values');
		this.metadataDirectory = path.join(this.directory, 'metadata');
		this.now = options.now ?? (() => Date.now());
		this.logger = options.logger ?? console;
		this.ready = Promise.all([
			mkdir(this.valuesDirectory, { recursive: true }),
			mkdir(this.metadataDirectory, { recursive: true })
		]);
		this.writeQueue = Promise.resolve();
	}

	pathsFor(key) {
		if (typeof key !== 'string' || key.length === 0) {
			throw new TypeError('KV key must be a non-empty string');
		}
		const id = digestKey(key);
		return {
			value: path.join(this.valuesDirectory, `${id}.bin`),
			metadata: path.join(this.metadataDirectory, `${id}.json`)
		};
	}

	enqueue(operation) {
		const pending = this.writeQueue.then(operation, operation);
		this.writeQueue = pending.catch(() => {});
		return pending;
	}

	async readEntry(key) {
		await this.ready;
		const paths = this.pathsFor(key);
		try {
			const record = JSON.parse(await readFile(paths.metadata, 'utf8'));
			if (record.key !== key) return null;
			if (record.expiration != null && record.expiration <= Math.floor(this.now() / 1000)) {
				await this.removePaths(paths);
				this.logger?.debug?.(`Expired local KV key removed: ${key}`);
				return null;
			}
			const value = await readFile(paths.value);
			return { record, value };
		} catch (error) {
			if (error?.code === 'ENOENT') return null;
			throw error;
		}
	}

	async removePaths(paths) {
		await Promise.all([
			rm(paths.value, { force: true }),
			rm(paths.metadata, { force: true })
		]);
	}

	async get(key, options) {
		const entry = await this.readEntry(key);
		if (!entry) return null;
		return this.decode(entry.value, normalizeType(options));
	}

	async getWithMetadata(key, options) {
		const entry = await this.readEntry(key);
		if (!entry) return { value: null, metadata: null };
		return {
			value: this.decode(entry.value, normalizeType(options)),
			metadata: entry.record.metadata ?? null
		};
	}

	decode(value, type) {
		if (type === 'arrayBuffer') return toArrayBuffer(value);
		const text = value.toString('utf8');
		return type === 'json' ? JSON.parse(text) : text;
	}

	async put(key, value, options = {}) {
		const paths = this.pathsFor(key);
		const content = await toBuffer(value);
		const nowSeconds = Math.floor(this.now() / 1000);
		let expiration = options.expiration == null ? null : Number(options.expiration);
		if (options.expirationTtl != null) {
			const ttl = Number(options.expirationTtl);
			if (!Number.isFinite(ttl) || ttl <= 0) throw new TypeError('expirationTtl must be greater than zero');
			expiration = nowSeconds + ttl;
		}
		if (expiration != null && (!Number.isFinite(expiration) || expiration <= 0)) {
			throw new TypeError('expiration must be a positive Unix timestamp');
		}
		const record = {
			key,
			expiration,
			metadata: options.metadata ?? null,
			updatedAt: new Date(this.now()).toISOString()
		};

		await this.ready;
		return this.enqueue(async () => {
			const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
			const valueTemp = `${paths.value}.${suffix}.tmp`;
			const metadataTemp = `${paths.metadata}.${suffix}.tmp`;
			try {
				await writeFile(valueTemp, content);
				await writeFile(metadataTemp, JSON.stringify(record));
				await rename(valueTemp, paths.value);
				await rename(metadataTemp, paths.metadata);
			} finally {
				await Promise.all([rm(valueTemp, { force: true }), rm(metadataTemp, { force: true })]);
			}
		});
	}

	async delete(key) {
		const paths = this.pathsFor(key);
		await this.ready;
		return this.enqueue(() => this.removePaths(paths));
	}

	async list(options = {}) {
		await this.ready;
		const prefix = options.prefix ?? '';
		const limit = Math.max(1, Math.min(DEFAULT_LIST_LIMIT, Number(options.limit) || DEFAULT_LIST_LIMIT));
		const after = decodeCursor(options.cursor);
		const files = await readdir(this.metadataDirectory);
		const entries = [];

		for (const file of files) {
			if (!file.endsWith('.json')) continue;
			try {
				const record = JSON.parse(await readFile(path.join(this.metadataDirectory, file), 'utf8'));
				if (record.expiration != null && record.expiration <= Math.floor(this.now() / 1000)) {
					await this.removePaths(this.pathsFor(record.key));
					continue;
				}
				if (record.key.startsWith(prefix) && (after == null || record.key > after)) entries.push(record);
			} catch (error) {
				if (error?.code !== 'ENOENT') throw error;
			}
		}

		entries.sort((left, right) => left.key.localeCompare(right.key));
		const page = entries.slice(0, limit);
		const listComplete = entries.length <= limit;
		return {
			keys: page.map((entry) => ({
				name: entry.key,
				expiration: entry.expiration ?? undefined,
				metadata: entry.metadata ?? undefined
			})),
			list_complete: listComplete,
			cursor: listComplete || page.length === 0 ? '' : encodeCursor(page.at(-1).key)
		};
	}
}

export function createLocalKvNamespace(options = {}) {
	return new LocalKVNamespace(options.rootDir, {
		logger: options.logger,
		now: options.now
	});
}

export function createLocalKV(directory, options) {
	return new LocalKVNamespace(directory, options);
}

export default LocalKVNamespace;
