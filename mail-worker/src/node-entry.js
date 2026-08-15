import { serve } from '@hono/node-server';

import { createNodeApplication, initializeLocalDatabase } from './node-app';
import { createLocalEnvironment, loadLocalConfig } from './runtime/local/config';
import { startLocalScheduler } from './runtime/scheduled-jobs';

async function main() {
	const config = loadLocalConfig();
	const runtime = createLocalEnvironment(config);

	if (config.autoInitDatabase) {
		await initializeLocalDatabase(runtime.env);
	}

	const app = createNodeApplication({
		env: runtime.env,
		staticDir: config.staticDir
	});
	const stopScheduler = startLocalScheduler(runtime.env);
	const server = serve({
		fetch: app.fetch,
		hostname: config.host,
		port: config.port
	});

	console.log(`cloud_mail_listening host=${config.host} port=${config.port}`);

	let stopping = false;
	const shutdown = async signal => {
		if (stopping) return;
		stopping = true;
		console.log(`cloud_mail_stopping signal=${signal}`);
		stopScheduler();
		await new Promise(resolve => server.close(resolve));
		await runtime.close();
		process.exitCode = 0;
	};

	process.on('SIGINT', () => void shutdown('SIGINT'));
	process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(error => {
	console.error('cloud_mail_start_failed', error);
	process.exitCode = 1;
});
