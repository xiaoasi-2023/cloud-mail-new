import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

function resolveDirectory(input) {
	const directory = typeof input === 'string' ? input : input?.directory ?? input?.rootDir;
	if (!directory) throw new TypeError('A storage directory is required');
	return path.resolve(directory);
}

function digestKey(key) {
	return createHash('sha256').update(key).digest('hex');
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
	throw new TypeError('Object values must be strings, ArrayBuffers, ArrayBuffer views, Blobs, or ReadableStreams');
}

function toArrayBuffer(buffer) {
	return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

class LocalR2ObjectBody {
	constructor(record, content) {
		Object.assign(this, record);
		this.content = content;
		this.bodyUsed = false;
		this.body = new ReadableStream({
			start: (controller) => {
				controller.enqueue(new Uint8Array(content));
				controller.close();
			}
		});
	}

	async arrayBuffer() {
		return toArrayBuffer(this.content);
	}

	async text() {
		return this.content.toString('utf8');
	}

	async json() {
		return JSON.parse(await this.text());
	}

	async blob() {
		return new Blob([this.content], { type: this.httpMetadata?.contentType ?? '' });
	}

	writeHttpMetadata(headers) {
		const metadata = this.httpMetadata ?? {};
		if (metadata.contentType) headers.set('content-type', metadata.contentType);
		if (metadata.contentLanguage) headers.set('content-language', metadata.contentLanguage);
		if (metadata.contentDisposition) headers.set('content-disposition', metadata.contentDisposition);
		if (metadata.contentEncoding) headers.set('content-encoding', metadata.contentEncoding);
		if (metadata.cacheControl) headers.set('cache-control', metadata.cacheControl);
		if (metadata.cacheExpiry) headers.set('expires', new Date(metadata.cacheExpiry).toUTCString());
	}
}

export class LocalObjectStorage {
	constructor(directory, options = {}) {
		this.directory = resolveDirectory(directory);
		this.objectsDirectory = path.join(this.directory, 'objects');
		this.metadataDirectory = path.join(this.directory, 'metadata');
		this.logger = options.logger ?? console;
		this.ready = Promise.all([
			mkdir(this.objectsDirectory, { recursive: true }),
			mkdir(this.metadataDirectory, { recursive: true })
		]);
		this.writeQueue = Promise.resolve();
	}

	pathsFor(key) {
		if (typeof key !== 'string' || key.length === 0) throw new TypeError('Object key must be a non-empty string');
		const id = digestKey(key);
		return {
			object: path.join(this.objectsDirectory, `${id}.bin`),
			metadata: path.join(this.metadataDirectory, `${id}.json`)
		};
	}

	enqueue(operation) {
		const pending = this.writeQueue.then(operation, operation);
		this.writeQueue = pending.catch(() => {});
		return pending;
	}

	async put(key, value, options = {}) {
		const paths = this.pathsFor(key);
		const content = await toBuffer(value);
		const etag = createHash('md5').update(content).digest('hex');
		const record = {
			key,
			size: content.byteLength,
			etag,
			httpEtag: `"${etag}"`,
			uploaded: new Date().toISOString(),
			httpMetadata: options.httpMetadata ?? {},
			customMetadata: options.customMetadata ?? {}
		};

		await this.ready;
		await this.enqueue(async () => {
			const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
			const objectTemp = `${paths.object}.${suffix}.tmp`;
			const metadataTemp = `${paths.metadata}.${suffix}.tmp`;
			try {
				await writeFile(objectTemp, content);
				await writeFile(metadataTemp, JSON.stringify(record));
				await rename(objectTemp, paths.object);
				await rename(metadataTemp, paths.metadata);
			} finally {
				await Promise.all([rm(objectTemp, { force: true }), rm(metadataTemp, { force: true })]);
			}
		});
		return record;
	}

	async get(key) {
		await this.ready;
		const paths = this.pathsFor(key);
		try {
			const [record, content] = await Promise.all([
				readFile(paths.metadata, 'utf8').then(JSON.parse),
				readFile(paths.object)
			]);
			if (record.key !== key) return null;
			return new LocalR2ObjectBody(record, content);
		} catch (error) {
			if (error?.code === 'ENOENT') return null;
			throw error;
		}
	}

	async delete(keys) {
		const keyList = Array.isArray(keys) ? keys : [keys];
		await this.ready;
		return this.enqueue(() => Promise.all(keyList.map(async (key) => {
			const paths = this.pathsFor(key);
			await Promise.all([rm(paths.object, { force: true }), rm(paths.metadata, { force: true })]);
		})));
	}
}

export function createLocalObjectStorage(options = {}) {
	return new LocalObjectStorage(options.rootDir, { logger: options.logger });
}

export default LocalObjectStorage;
