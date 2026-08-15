import { describe, expect, it } from 'vitest';

import { localConfigInternals, loadLocalConfig } from '../src/runtime/local/config';

describe('local runtime configuration', () => {
	it('parses JSON and comma-separated domains', () => {
		expect(localConfigInternals.parseDomains('["Example.com", "@mail.example.com"]'))
			.toEqual(['example.com', 'mail.example.com']);
		expect(localConfigInternals.parseDomains('Example.com, @mail.example.com, example.com'))
			.toEqual(['example.com', 'mail.example.com']);
	});

	it('requires the admin, JWT secret and domains', () => {
		expect(() => loadLocalConfig({
			ADMIN_EMAIL: 'admin@example.com',
			JWT_SECRET: 'secret',
			MAIL_DOMAINS: ''
		})).toThrow(/MAIL_DOMAINS/);
	});

	it('maps Docker environment variables to the legacy worker environment', () => {
		const config = loadLocalConfig({
			ADMIN_EMAIL: 'Admin@Example.com',
			JWT_SECRET: 'secret',
			MAIL_DOMAINS: 'example.com',
			PORT: '9000',
			ANALYSIS_CACHE: 'true',
			INTERNAL_EMAIL_SECRET: 'relay-secret'
		});
		expect(config.port).toBe(9000);
		expect(config.env.admin).toBe('admin@example.com');
		expect(config.env.domain).toEqual(['example.com']);
		expect(config.env.analysis_cache).toBe(true);
		expect(config.env.INTERNAL_EMAIL_SECRET).toBe('relay-secret');
	});
});
