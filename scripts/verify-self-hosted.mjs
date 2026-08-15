import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerRoot = path.join(repositoryRoot, 'mail-worker');
const runtimeEntry = path.join(workerRoot, 'dist-server', 'node-entry.cjs');
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'cloud-mail-self-hosted-'));
const port = await reservePort();
const baseUrl = `http://127.0.0.1:${port}`;
const adminEmail = 'admin@example.com';
const adminPassword = 'AdminPass123!';
const jwtSecret = 'verification-jwt-secret-123456789';
const relaySecret = 'verification-relay-secret-123456789';
const requireFromWorker = createRequire(path.join(workerRoot, 'package.json'));
const Database = requireFromWorker('better-sqlite3');
const { signRelayRequest } = await import(
	pathToFileURL(path.join(repositoryRoot, 'mail-relay-worker', 'src', 'index.js'))
);

let server;

try {
	server = await startServer(true);
	await waitForHealth();
	console.log('HEALTH_INITIAL=200');

	createAdmin();
	const token = await generateToken();
	console.log(`GEN_TOKEN=200 TOKEN_LENGTH=${token.length}`);

	await createMailbox(token);
	console.log('ADD_USER=200 ADDRESS=temp001@example.com');

	await ingestMessage();
	console.log('RELAY_INGEST=200 ACTION=accept');

	const messages = await listMessages(token);
	assert(messages.length === 1, `Expected one message, received ${messages.length}`);
	assert(messages[0].subject === 'Self-hosted verification', 'Unexpected stored subject');
	console.log(`EMAIL_LIST=200 COUNT=${messages.length} SUBJECT=${messages[0].subject}`);

	const attachmentKey = latestAttachmentKey();
	const attachmentResponse = await fetch(`${baseUrl}/${attachmentKey}`);
	assert(attachmentResponse.ok, `Attachment returned ${attachmentResponse.status}`);
	assert(await attachmentResponse.text() === 'attachment-content', 'Attachment content mismatch');
	console.log(`ATTACHMENT_GET=${attachmentResponse.status} KEY=${attachmentKey}`);

	await stopServer();
	server = await startServer(false);
	await waitForHealth();
	const restartToken = await generateToken();
	const persistedMessages = await listMessages(restartToken);
	assert(persistedMessages.length === 1, 'Message did not survive restart');
	console.log(`RESTART_PERSISTENCE=OK COUNT=${persistedMessages.length}`);
	console.log('VERIFY_SELF_HOSTED=PASS');
} finally {
	await stopServer();
	await rm(dataDir, { recursive: true, force: true });
}

async function reservePort() {
	return new Promise((resolve, reject) => {
		const listener = net.createServer();
		listener.once('error', reject);
		listener.listen(0, '127.0.0.1', () => {
			const address = listener.address();
			listener.close(error => error ? reject(error) : resolve(address.port));
		});
	});
}

async function startServer(autoInit) {
	const child = spawn(process.execPath, [runtimeEntry], {
		cwd: workerRoot,
		env: {
			...process.env,
			DATA_DIR: dataDir,
			ADMIN_EMAIL: adminEmail,
			JWT_SECRET: jwtSecret,
			MAIL_DOMAINS: 'example.com',
			INTERNAL_EMAIL_SECRET: relaySecret,
			AUTO_INIT_DATABASE: autoInit ? 'true' : 'false',
			HOST: '127.0.0.1',
			PORT: String(port),
			ORM_LOG: 'false'
		},
		stdio: ['ignore', 'pipe', 'pipe']
	});
	child.stdout.on('data', chunk => process.stderr.write(chunk));
	child.stderr.on('data', chunk => process.stderr.write(chunk));
	child.once('exit', code => {
		if (server === child && code !== 0 && code !== null) {
			console.error(`SERVER_EXITED=${code}`);
		}
	});
	return child;
}

async function stopServer() {
	if (!server || server.exitCode !== null) {
		server = undefined;
		return;
	}
	const child = server;
	server = undefined;
	child.kill('SIGTERM');
	await Promise.race([
		new Promise(resolve => child.once('exit', resolve)),
		new Promise(resolve => setTimeout(resolve, 5000))
	]);
	if (child.exitCode === null) child.kill('SIGKILL');
}

async function waitForHealth() {
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		if (server?.exitCode !== null) throw new Error(`Server exited with ${server.exitCode}`);
		try {
			const response = await fetch(`${baseUrl}/healthz`);
			const body = await response.json();
			if (response.ok && body.ok === true) return;
		} catch {
			// Startup is still in progress.
		}
		await new Promise(resolve => setTimeout(resolve, 200));
	}
	throw new Error('Timed out waiting for health check');
}

function createAdmin() {
	const database = new Database(path.join(dataDir, 'cloud-mail.sqlite'));
	try {
		const salt = crypto.randomBytes(16).toString('base64');
		const hash = crypto.createHash('sha256').update(salt + adminPassword).digest('base64');
		const insert = database.transaction(() => {
			const result = database.prepare(
				'INSERT INTO user (email, type, password, salt) VALUES (?, ?, ?, ?)'
			).run(adminEmail, 1, hash, salt);
			const userId = Number(result.lastInsertRowid);
			database.prepare(
				'INSERT INTO account (email, name, user_id) VALUES (?, ?, ?)'
			).run(adminEmail, 'admin', userId);
		});
		insert();
	} finally {
		database.close();
	}
}

async function generateToken() {
	const response = await postJson('/api/public/genToken', {
		email: adminEmail,
		password: adminPassword
	});
	assert(response.code === 200 && response.data?.token, JSON.stringify(response));
	return response.data.token;
}

async function createMailbox(token) {
	const response = await postJson('/api/public/addUser', {
		list: [{ email: 'temp001@example.com', password: 'TempPass123!' }]
	}, token);
	assert(response.code === 200, JSON.stringify(response));
}

async function listMessages(token) {
	const response = await postJson('/api/public/emailList', {
		toEmail: 'temp001@example.com',
		timeSort: 'desc',
		size: 20,
		num: 1
	}, token);
	assert(response.code === 200, JSON.stringify(response));
	return response.data;
}

async function postJson(route, body, token = '') {
	const response = await fetch(`${baseUrl}${route}`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			...(token ? { authorization: token } : {})
		},
		body: JSON.stringify(body)
	});
	return response.json();
}

async function ingestMessage() {
	const boundary = 'verification-boundary';
	const rawBytes = new TextEncoder().encode([
		'From: Sender <sender@outside.test>',
		'To: temp001@example.com',
		'Subject: Self-hosted verification',
		'Message-ID: <self-hosted-verification@outside.test>',
		`Content-Type: multipart/mixed; boundary="${boundary}"`,
		'',
		`--${boundary}`,
		'Content-Type: text/plain; charset=utf-8',
		'',
		'Verification body.',
		`--${boundary}`,
		'Content-Type: text/plain; name="code.txt"',
		'Content-Disposition: attachment; filename="code.txt"',
		'Content-Transfer-Encoding: base64',
		'',
		Buffer.from('attachment-content').toString('base64'),
		`--${boundary}--`,
		''
	].join('\r\n'));
	const timestamp = String(Math.floor(Date.now() / 1000));
	const nonce = crypto.randomUUID();
	const from = 'sender@outside.test';
	const to = 'temp001@example.com';
	const signature = await signRelayRequest({
		secret: relaySecret,
		timestamp,
		nonce,
		from,
		to,
		rawBytes
	});
	const response = await fetch(`${baseUrl}/api/internal/email/ingest`, {
		method: 'POST',
		headers: {
			'content-type': 'message/rfc822',
			'x-cloudmail-timestamp': timestamp,
			'x-cloudmail-nonce': nonce,
			'x-cloudmail-from': encodeURIComponent(from),
			'x-cloudmail-to': encodeURIComponent(to),
			'x-cloudmail-signature': signature
		},
		body: rawBytes
	});
	const result = await response.json();
	assert(response.ok && result.action === 'accept', JSON.stringify(result));
}

function latestAttachmentKey() {
	const database = new Database(path.join(dataDir, 'cloud-mail.sqlite'), { readonly: true });
	try {
		const row = database.prepare('SELECT key FROM attachments ORDER BY att_id DESC LIMIT 1').get();
		assert(row?.key, 'Attachment database record is missing');
		return row.key;
	} finally {
		database.close();
	}
}

function assert(condition, message) {
	if (!condition) throw new Error(message);
}
