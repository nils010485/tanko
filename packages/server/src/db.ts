/**
 * SQLite persistence (node:sqlite, no native build step).
 * The schema grows with the features; scaffolding starts with a KV settings
 * table - library/chapters/jobs/schedules tables are added by their modules.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

const MAX_PREPARED_STATEMENTS = 256;

/** ALTER TABLE helper: adds `ddl` (must reference `name`) to `table` when the column is missing. */
export function addColumn(db: Database, table: string, columns: Array<{ name: string }>, name: string, ddl: string): void {
    if (!columns.some(column => column.name === name)) {
        db.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
}

export class Database {
    readonly db: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private txDepth = 0;

    constructor(dataDirectory: string) {
        fs.mkdirSync(dataDirectory, { recursive: true });
        const file = resolveDatabaseFile(dataDirectory);
        this.db = new DatabaseSync(file);
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
        this.db.exec('PRAGMA busy_timeout = 5000;');
        this.db.exec('PRAGMA temp_store = MEMORY;');
        this.db.exec('PRAGMA cache_size = -32000;');
        this.db.exec('PRAGMA foreign_keys = ON;');
        this.transaction(() => this.migrate());
    }

    prepare(sql: string): StatementSync {
        const cached = this.statements.get(sql);
        if (cached) {
            return cached;
        }
        const stmt = this.db.prepare(sql);
        if (this.statements.size >= MAX_PREPARED_STATEMENTS) {
            const oldest = this.statements.keys().next().value;
            if (oldest !== undefined) {
                this.statements.delete(oldest);
            }
        }
        this.statements.set(sql, stmt);
        return stmt;
    }

    get setupPending(): boolean {
        return this.kvGet('setup-pending') === '1';
    }

    completeSetup(): void {
        this.kvSet('setup-pending', '0');
    }

    private migrate(): void {
        if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'settings'").get()) return;
        this.db.exec(`
            CREATE TABLE settings (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
        `);
        this.kvSet('setup-pending', '1');
    }

    kvGet(key: string): string | undefined {
        const row = this.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
        return row?.value;
    }

    kvSet(key: string, value: string): void {
        this.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    }

    transaction<T>(fn: () => T): T {
        const depth = this.txDepth;
        const savepoint = depth > 0 ? `sp_${depth}` : undefined;
        this.db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
        this.txDepth++;
        try {
            const result = fn();
            this.db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
            return result;
        } catch (error) {
            try {
                if (savepoint) {
                    this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
                    this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
                } else {
                    this.db.exec('ROLLBACK');
                }
            } catch {
                /* already rolled back */
            }
            throw error;
        } finally {
            this.txDepth--;
        }
    }

    close(): void {
        this.statements.clear();
        this.db.close();
    }
}

/** Legacy hakuneko.db → tanko.db rename at startup. */
function resolveDatabaseFile(dataDirectory: string): string {
    const file = path.join(dataDirectory, 'tanko.db');
    const legacy = path.join(dataDirectory, 'hakuneko.db');
    if (fs.existsSync(file)) {
        if (fs.existsSync(legacy)) {
            console.warn(`[db] both tanko.db and hakuneko.db exist in ${dataDirectory}; ignoring hakuneko.db`);
        }
        return file;
    }
    if (fs.existsSync(legacy)) {
        // checkpoint so no pending write is lost by the rename; on contention
        // keep the legacy name and retry next boot
        const legacyDb = new DatabaseSync(legacy);
        const checkpoint = legacyDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number; checkpointed: number };
        legacyDb.close();
        if (checkpoint.busy || checkpoint.checkpointed !== checkpoint.log) {
            console.warn(`[db] could not checkpoint hakuneko.db (locked by another process); keeping the legacy name for this boot`);
            return legacy;
        }
        try {
            fs.renameSync(legacy, file);
        } catch (error) {
            console.warn(`[db] rename hakuneko.db → tanko.db failed (${(error as Error).message}); keeping the legacy name`);
            return legacy;
        }
    }
    return file;
}
