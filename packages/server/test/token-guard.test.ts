import { TOKEN_HEADER } from '@tanko/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiToken, registerTokenGuard } from '../src/util/token-guard.js';

let app: FastifyInstance;

beforeAll(async () => {
    app = Fastify();
    registerTokenGuard(app);
    app.get('/api/read', async () => ({ ok: true }));
    app.post('/api/mutate', async () => ({ ok: true }));
    await app.ready();
});

afterAll(async () => {
    await app.close();
});

describe('token guard', () => {
    it('serves the boot token on GET /api/bootstrap without auth', async () => {
        const response = await app.inject({ method: 'GET', url: '/api/bootstrap' });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ token: apiToken, authEnabled: false });
        expect(response.headers['cache-control']).toContain('no-store');
    });

    it('lets GETs through without a token', async () => {
        const response = await app.inject({ method: 'GET', url: '/api/read' });
        expect(response.statusCode).toBe(200);
    });

    it('rejects mutations without or with a wrong token', async () => {
        const missing = await app.inject({ method: 'POST', url: '/api/mutate' });
        expect(missing.statusCode).toBe(403);
        const wrong = await app.inject({ method: 'POST', url: '/api/mutate', headers: { [TOKEN_HEADER]: 'nope' } });
        expect(wrong.statusCode).toBe(403);
    });

    it('accepts mutations echoing the boot token', async () => {
        const response = await app.inject({ method: 'POST', url: '/api/mutate', headers: { [TOKEN_HEADER]: apiToken } });
        expect(response.statusCode).toBe(200);
    });

    it('rejects a Host header that is neither the public URL nor a loopback host', async () => {
        const evil = await app.inject({ method: 'GET', url: '/api/read', headers: { host: 'rebind.evil.example' } });
        expect(evil.statusCode).toBe(403);
        const ipv6 = await app.inject({ method: 'GET', url: '/api/read', headers: { host: '[::1]:8080' } });
        expect(ipv6.statusCode).toBe(200);
    });

    it('allows the configured public URL host', async () => {
        const publicApp = Fastify();
        registerTokenGuard(publicApp, undefined, { publicUrl: 'https://tanko.example:8443' });
        publicApp.get('/api/read', async () => ({ ok: true }));
        await publicApp.ready();
        try {
            expect((await publicApp.inject({ method: 'GET', url: '/api/read', headers: { host: 'tanko.example:8443' } })).statusCode).toBe(200);
            expect((await publicApp.inject({ method: 'GET', url: '/api/read', headers: { host: 'other.example' } })).statusCode).toBe(403);
        } finally {
            await publicApp.close();
        }
    });
});
