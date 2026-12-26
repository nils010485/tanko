import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TOKEN_HEADER } from '@tanko/shared';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from '../src/db.js';
import type { DownloadQueue } from '../src/downloader/queue.js';
import { registerSettingsRoutes } from '../src/routes/settings.js';
import { registerTokenGuard } from '../src/util/token-guard.js';

let directory: string;

beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tanko-setup-'));
});

afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
});

describe('first-run setup', () => {
    it('survives an interrupted setup and only dismisses it on a protected, idempotent request', async () => {
        const initial = new Database(directory);
        expect(initial.setupPending).toBe(true);
        initial.close();
        const db = new Database(directory);
        const app = Fastify();
        registerTokenGuard(app, undefined, { setupPending: () => db.setupPending });
        registerSettingsRoutes(app, {} as DownloadQueue, db);
        try {
            const boot = (await app.inject('/api/bootstrap')).json();
            expect(boot.setupPending).toBe(true);
            const url = '/api/settings/setup/complete';
            expect((await app.inject({ method: 'POST', url })).statusCode).toBe(403);
            expect(db.setupPending).toBe(true);
            const complete = () => app.inject({ method: 'POST', url, headers: { [TOKEN_HEADER]: boot.token } });
            expect((await complete()).statusCode).toBe(200);
            expect((await complete()).statusCode).toBe(200);
            expect((await app.inject('/api/bootstrap')).json().setupPending).toBe(false);
        } finally {
            await app.close();
            db.close();
        }
        const reopened = new Database(directory);
        expect(reopened.setupPending).toBe(false);
        reopened.close();
    });

    it('does not interrupt existing installations even with no saved preferences', () => {
        const legacy = new DatabaseSync(path.join(directory, 'tanko.db'));
        legacy.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        legacy.close();
        const upgraded = new Database(directory);
        expect(upgraded.setupPending).toBe(false);
        upgraded.close();
    });
});
