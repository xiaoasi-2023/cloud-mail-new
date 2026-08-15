import BetterSqlite3 from 'better-sqlite3';

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

function createVerboseLogger(logger) {
	if (typeof logger === 'function') return logger;
	if (!logger || typeof logger !== 'object') return undefined;

	for (const method of ['debug', 'info', 'log']) {
		if (typeof logger[method] === 'function') {
			return sql => logger[method](sql);
		}
	}
	return undefined;
}

function normalizeBinding(value) {
	if (value instanceof ArrayBuffer) {
		return Buffer.from(value);
	}
	if (ArrayBuffer.isView(value) && !Buffer.isBuffer(value)) {
		return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	}
	return value;
}

function normalizeBindings(values) {
	return values.map(normalizeBinding);
}

function statementCount(sql) {
	let count = 0;
	let hasContent = false;
	let quote = null;
	let lineComment = false;
	let blockComment = false;

	for (let index = 0; index < sql.length; index += 1) {
		const char = sql[index];
		const next = sql[index + 1];

		if (lineComment) {
			if (char === '\n') lineComment = false;
			continue;
		}
		if (blockComment) {
			if (char === '*' && next === '/') {
				blockComment = false;
				index += 1;
			}
			continue;
		}
		if (quote) {
			if (char === quote) {
				if (next === quote) {
					index += 1;
				} else {
					quote = null;
				}
			}
			continue;
		}
		if (char === '-' && next === '-') {
			lineComment = true;
			index += 1;
			continue;
		}
		if (char === '/' && next === '*') {
			blockComment = true;
			index += 1;
			continue;
		}
		if (char === "'" || char === '"' || char === '`') {
			quote = char;
			hasContent = true;
			continue;
		}
		if (char === ';') {
			if (hasContent) count += 1;
			hasContent = false;
			continue;
		}
		if (!/\s/.test(char)) hasContent = true;
	}

	return count + (hasContent ? 1 : 0);
}

function databaseSize(database) {
	const pageCount = database.pragma('page_count', { simple: true });
	const pageSize = database.pragma('page_size', { simple: true });
	return Number(pageCount) * Number(pageSize);
}

function resultMeta(database, startedAt, changes = 0, lastRowId = 0, rowsRead = 0) {
	return {
		changed_db: changes > 0,
		changes,
		duration: performance.now() - startedAt,
		last_row_id: Number(lastRowId || 0),
		rows_read: rowsRead,
		rows_written: changes,
		size_after: databaseSize(database),
	};
}

class LocalD1PreparedStatement {
	constructor(owner, sql, bindings = []) {
		this.owner = owner;
		this.sql = sql;
		this.bindings = bindings;
	}

	bind(...values) {
		this.owner.assertOpen();
		return new LocalD1PreparedStatement(this.owner, this.sql, normalizeBindings(values));
	}

	async first(columnName) {
		return this.execute('first', { columnName });
	}

	async all() {
		return this.execute('all');
	}

	async run() {
		return this.execute('run');
	}

	async raw(options = {}) {
		return this.execute('raw', options);
	}

	execute(mode, options = {}) {
		this.owner.assertOpen();
		const startedAt = performance.now();
		const beforeChanges = this.owner.totalChanges();
		const statement = this.owner.native.prepare(this.sql);

		if (mode === 'first') {
			if (!statement.reader) {
				statement.run(...this.bindings);
				return null;
			}
			const row = statement.get(...this.bindings);
			if (row === undefined) return null;
			if (options.columnName === undefined) return row;
			if (!Object.hasOwn(row, options.columnName)) {
				throw new Error(`Column not found: ${options.columnName}`);
			}
			return row[options.columnName];
		}

		if (mode === 'raw') {
			if (!statement.reader) {
				statement.run(...this.bindings);
				return [];
			}
			const rows = statement.raw(true).all(...this.bindings);
			if (options.columnNames === true) {
				return [statement.columns().map(column => column.name), ...rows];
			}
			return rows;
		}

		let results = [];
		let changes = 0;
		let lastRowId = 0;
		if (statement.reader) {
			results = statement.all(...this.bindings);
			changes = this.owner.totalChanges() - beforeChanges;
			lastRowId = this.owner.lastInsertRowId();
		} else {
			const info = statement.run(...this.bindings);
			changes = Number(info.changes);
			lastRowId = info.lastInsertRowid;
		}

		return {
			success: true,
			results,
			meta: resultMeta(this.owner.native, startedAt, changes, lastRowId, results.length),
		};
	}
}

export class LocalD1Database {
	constructor(filename = ':memory:', options = {}) {
		const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
		const connectionOptions = { timeout: busyTimeoutMs };
		const verbose = options.verbose ?? createVerboseLogger(options.logger);
		if (options.fileMustExist !== undefined) {
			connectionOptions.fileMustExist = options.fileMustExist;
		}
		if (options.readonly !== undefined) {
			connectionOptions.readonly = options.readonly;
		}
		if (verbose !== undefined) {
			connectionOptions.verbose = verbose;
		}

		this.closed = false;
		this.native = new BetterSqlite3(filename, connectionOptions);

		this.native.pragma(`busy_timeout = ${Number(busyTimeoutMs)}`);
		if (!options.readonly) {
			this.native.pragma('journal_mode = WAL');
		}
	}

	assertOpen() {
		if (this.closed || !this.native.open) {
			throw new Error('Local D1 database is closed');
		}
	}

	totalChanges() {
		return Number(this.native.prepare('SELECT total_changes() AS value').pluck().get());
	}

	lastInsertRowId() {
		return this.native.prepare('SELECT last_insert_rowid() AS value').pluck().get();
	}

	prepare(sql) {
		this.assertOpen();
		return new LocalD1PreparedStatement(this, sql);
	}

	async batch(statements) {
		this.assertOpen();
		if (!Array.isArray(statements)) {
			throw new TypeError('batch() expects an array of prepared statements');
		}
		for (const statement of statements) {
			if (!(statement instanceof LocalD1PreparedStatement) || statement.owner !== this) {
				throw new TypeError('batch() only accepts statements prepared by this database');
			}
		}

		const executeBatch = this.native.transaction(items =>
			items.map(statement => statement.execute('run')),
		);
		return executeBatch(statements);
	}

	async exec(sql) {
		this.assertOpen();
		const startedAt = performance.now();
		this.native.exec(sql);
		return {
			count: statementCount(sql),
			duration: performance.now() - startedAt,
		};
	}

	async close() {
		if (!this.closed && this.native.open) {
			this.native.close();
		}
		this.closed = true;
	}
}

export function createLocalD1Database(filename, options) {
	return new LocalD1Database(filename, options);
}

export function createD1CompatDatabase(options = {}) {
	const { path = ':memory:', ...databaseOptions } = options;
	return new LocalD1Database(path, databaseOptions);
}

export default createLocalD1Database;
