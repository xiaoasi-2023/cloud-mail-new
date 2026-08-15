import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		environment: 'node',
		include: ['test/local-*.spec.js', 'test/internal-email-api.spec.js', 'test/node-*.spec.js'],
		testTimeout: 15000
	}
});
