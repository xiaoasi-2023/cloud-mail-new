// @vitest-environment node

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	createD1CompatDatabase,
	createLocalD1Database,
} from '../src/runtime/local/d1-compat.js';

const resources = [];

function openDatabase(options) {
	const directory = mkdtempSync(join(tmpdir(), 'cloudmail-d1-'));
	const database = createLocalD1Database(join(directory, 'mail.db'), options);
	resources.push({ database, directory });
	return database;
}

afterEach(async () => {
	for (const { database, directory } of resources.splice(0)) {
		await database.close();
		rmSync(directory, { force: true, recursive: true });
	}
});

describe('LocalD1Database', () => {
	it('enables WAL and configures busy_timeout', async () => {
		const database = openDatabase({ busyTimeoutMs: 1_234 });

		expect(await database.prepare('PRAGMA journal_mode').first('journal_mode')).toBe('wal');
		expect(await database.prepare('PRAGMA busy_timeout').first('timeout')).toBe(1_234);
	});

	it('exposes the runtime factory with path and logger options', async () => {
		const directory = mkdtempSync(join(tmpdir(), 'cloudmail-d1-factory-'));
		const path = join(directory, 'mail.db');
		const statements = [];
		const database = createD1CompatDatabase({
			path,
			logger: sql => statements.push(sql),
		});
		resources.push({ database, directory });

		expect(database).toMatchObject({
			prepare: expect.any(Function),
			batch: expect.any(Function),
			exec: expect.any(Function),
			close: expect.any(Function),
		});
		await database.prepare('SELECT 1 AS value').first();
		expect(statements).toContain('SELECT 1 AS value');
	});

	it('supports exec, bind, first, all, run, and raw', async () => {
		const database = openDatabase();
		const executed = await database.exec(`
			CREATE TABLE mailbox (id INTEGER PRIMARY KEY, address TEXT UNIQUE, payload BLOB);
			CREATE INDEX mailbox_address_idx ON mailbox(address);
		`);
		expect(executed.count).toBe(2);
		expect(executed.duration).toBeGreaterThanOrEqual(0);

		const inserted = await database
			.prepare('INSERT INTO mailbox (address, payload) VALUES (?, ?)')
			.bind('first@example.test', new Uint8Array([1, 2, 3]))
			.run();
		expect(inserted.success).toBe(true);
		expect(inserted.results).toEqual([]);
		expect(inserted.meta).toMatchObject({
			changed_db: true,
			changes: 1,
			last_row_id: 1,
			rows_read: 0,
			rows_written: 1,
		});

		expect(
			await database.prepare('SELECT address FROM mailbox WHERE id = ?').bind(1).first(),
		).toEqual({ address: 'first@example.test' });
		expect(
			await database
				.prepare('SELECT address FROM mailbox WHERE id = ?')
				.bind(1)
				.first('address'),
		).toBe('first@example.test');
		expect(await database.prepare('SELECT address FROM mailbox WHERE id = 99').first()).toBeNull();

		const selected = await database.prepare('SELECT id, address FROM mailbox ORDER BY id').all();
		expect(selected.success).toBe(true);
		expect(selected.results).toEqual([{ id: 1, address: 'first@example.test' }]);
		expect(selected.meta.rows_read).toBe(1);

		expect(
			await database.prepare('SELECT id, address FROM mailbox ORDER BY id').raw(),
		).toEqual([[1, 'first@example.test']]);
		expect(
			await database
				.prepare('SELECT id, address FROM mailbox ORDER BY id')
				.raw({ columnNames: true }),
		).toEqual([
			['id', 'address'],
			[1, 'first@example.test'],
		]);
	});

	it('returns rows from statements with RETURNING', async () => {
		const database = openDatabase();
		await database.exec('CREATE TABLE token (id INTEGER PRIMARY KEY, value TEXT)');

		const result = await database
			.prepare('INSERT INTO token (value) VALUES (?) RETURNING id, value')
			.bind('abc')
			.run();

		expect(result.results).toEqual([{ id: 1, value: 'abc' }]);
		expect(result.meta).toMatchObject({
			changed_db: true,
			changes: 1,
			last_row_id: 1,
			rows_read: 1,
			rows_written: 1,
		});
	});

	it('commits a successful batch and rolls back the whole failing batch', async () => {
		const database = openDatabase();
		await database.exec('CREATE TABLE account (id INTEGER PRIMARY KEY, email TEXT UNIQUE)');

		const committed = await database.batch([
			database.prepare('INSERT INTO account (email) VALUES (?)').bind('a@example.test'),
			database.prepare('SELECT email FROM account ORDER BY id'),
		]);
		expect(committed).toHaveLength(2);
		expect(committed[1].results).toEqual([{ email: 'a@example.test' }]);

		await expect(
			database.batch([
				database.prepare('INSERT INTO account (email) VALUES (?)').bind('b@example.test'),
				database.prepare('INSERT INTO account (email) VALUES (?)').bind('a@example.test'),
			]),
		).rejects.toThrow();

		const rows = await database.prepare('SELECT email FROM account ORDER BY id').all();
		expect(rows.results).toEqual([{ email: 'a@example.test' }]);
	});

	it('prepares batch statements lazily so migrations can use newly added columns', async () => {
		const database = openDatabase();
		await database.exec('CREATE TABLE message (id INTEGER PRIMARY KEY)');

		await database.batch([
			database.prepare("ALTER TABLE message ADD COLUMN subject TEXT NOT NULL DEFAULT ''"),
			database.prepare("UPDATE message SET subject = 'ready'")
		]);

		const columns = await database.prepare("SELECT name FROM pragma_table_info('message')").all();
		expect(columns.results.map(row => row.name)).toContain('subject');
	});

	it('rejects statements after close', async () => {
		const database = openDatabase();
		const statement = database.prepare('SELECT 1 AS value');
		await database.close();

		await expect(statement.all()).rejects.toThrow('Local D1 database is closed');
		expect(() => database.prepare('SELECT 1')).toThrow('Local D1 database is closed');
	});
});
