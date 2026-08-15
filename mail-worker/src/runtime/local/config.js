import fs from 'node:fs';
import path from 'node:path';

import { createD1CompatDatabase } from './d1-compat.js';
import { createLocalKvNamespace } from './kv-compat.js';
import { createLocalObjectStorage } from './object-storage.js';

const workerRoot = path.resolve(process.env.WORKER_ROOT || process.cwd());

export function loadLocalConfig(source = process.env) {
	const dataDir = path.resolve(source.DATA_DIR || path.join(workerRoot, 'data'));
	const databasePath = path.resolve(source.DB_PATH || path.join(dataDir, 'cloud-mail.sqlite'));
	const kvDir = path.resolve(source.KV_DIR || path.join(dataDir, 'kv'));
	const objectDir = path.resolve(source.OBJECT_DIR || path.join(dataDir, 'objects'));
	const staticDir = path.resolve(source.STATIC_DIR || path.join(workerRoot, 'dist'));
	const domains = parseDomains(source.MAIL_DOMAINS || source.DOMAIN || '[]');
	const jwtSecret = String(source.JWT_SECRET || '').trim();
	const admin = String(source.ADMIN_EMAIL || source.ADMIN || '').trim().toLowerCase();

	if (!jwtSecret) {
		throw new Error('JWT_SECRET is required');
	}
	if (!admin) {
		throw new Error('ADMIN_EMAIL is required');
	}
	if (domains.length === 0) {
		throw new Error('MAIL_DOMAINS must contain at least one domain');
	}

	return {
		host: source.HOST || '0.0.0.0',
		port: positiveInteger(source.PORT, 8787),
		dataDir,
		databasePath,
		kvDir,
		objectDir,
		staticDir,
		autoInitDatabase: parseBoolean(source.AUTO_INIT_DATABASE, true),
		env: {
			admin,
			domain: domains,
			jwt_secret: jwtSecret,
			orm_log: parseBoolean(source.ORM_LOG, false),
			analysis_cache: parseBoolean(source.ANALYSIS_CACHE, false),
			ai_model: source.AI_MODEL || '',
			project_link: parseBoolean(source.PROJECT_LINK, true),
			linuxdo_switch: parseBoolean(source.LINUXDO_SWITCH, false),
			linuxdo_client_id: source.LINUXDO_CLIENT_ID || '',
			linuxdo_client_secret: source.LINUXDO_CLIENT_SECRET || '',
			linuxdo_callback_url: source.LINUXDO_CALLBACK_URL || '',
			daily_job_hour: integerInRange(source.DAILY_JOB_HOUR, 0, 23, 0),
			INTERNAL_EMAIL_SECRET: source.INTERNAL_EMAIL_SECRET || '',
			INTERNAL_EMAIL_MAX_BYTES: positiveInteger(source.INTERNAL_EMAIL_MAX_BYTES, 25 * 1024 * 1024),
			INTERNAL_EMAIL_MAX_SKEW_SECONDS: positiveInteger(source.INTERNAL_EMAIL_MAX_SKEW_SECONDS, 300),
			internal_email_secret: source.INTERNAL_EMAIL_SECRET || '',
			internal_email_max_bytes: positiveInteger(source.INTERNAL_EMAIL_MAX_BYTES, 25 * 1024 * 1024),
			internal_email_max_skew_seconds: positiveInteger(source.INTERNAL_EMAIL_MAX_SKEW_SECONDS, 300)
		}
	};
}

export function createLocalEnvironment(config, options = {}) {
	fs.mkdirSync(config.dataDir, { recursive: true });
	fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
	fs.mkdirSync(config.kvDir, { recursive: true });
	fs.mkdirSync(config.objectDir, { recursive: true });

	const logger = options.logger || console;
	const db = createD1CompatDatabase({
		path: config.databasePath,
		logger: config.env.orm_log ? logger : undefined
	});
	const kv = createLocalKvNamespace({ rootDir: config.kvDir, logger });
	const r2 = createLocalObjectStorage({ rootDir: config.objectDir, logger });
	const env = {
		...config.env,
		db,
		kv,
		r2,
		ai: createDisabledAi()
	};

	return {
		env,
		async close() {
			await Promise.resolve(kv.close?.());
			await Promise.resolve(r2.close?.());
			await Promise.resolve(db.close?.());
		}
	};
}

function parseDomains(value) {
	if (Array.isArray(value)) return normalizeDomains(value);
	const text = String(value || '').trim();
	if (!text) return [];
	try {
		const parsed = JSON.parse(text);
		if (Array.isArray(parsed)) return normalizeDomains(parsed);
	} catch {
		// Comma-separated configuration is supported for Docker environment files.
	}
	return normalizeDomains(text.split(','));
}

function normalizeDomains(values) {
	return [...new Set(values
		.map(value => String(value || '').trim().toLowerCase().replace(/^@/, '').replace(/\.$/, ''))
		.filter(Boolean))];
}

function parseBoolean(value, fallback) {
	if (value === undefined || value === null || value === '') return fallback;
	if (typeof value === 'boolean') return value;
	return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function positiveInteger(value, fallback) {
	const parsed = Number.parseInt(String(value ?? ''), 10);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function integerInRange(value, min, max, fallback) {
	const parsed = Number.parseInt(String(value ?? ''), 10);
	return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function createDisabledAi() {
	return {
		async run() {
			return { response: '{"code":""}' };
		}
	};
}

export const localConfigInternals = {
	parseDomains,
	parseBoolean,
	positiveInteger,
	integerInRange
};
