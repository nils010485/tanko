import type { FastifyInstance } from 'fastify';
import type { CoverService } from '../library/covers.js';

export function registerCoverRoutes(app: FastifyInstance, covers: CoverService): void {
    app.get<{ Params: { entryId: string } }>('/api/library/:entryId/cover', async (request, reply) => {
        const entryId = Number(request.params.entryId);
        const cover = covers.getCoverWithMeta(entryId);
        if (!cover) {
            return reply.code(404).send({ error: 'No cached cover for this entry' });
        }
        const etag = `"cover-${entryId}-${cover.updatedAt}"`;
        if (request.headers['if-none-match'] === etag) {
            return reply.code(304).header('ETag', etag).send();
        }
        return reply
            .header('Content-Type', 'image/webp')
            .header('X-Content-Type-Options', 'nosniff')
            .header('ETag', etag)
            .header('Cache-Control', 'public, max-age=300')
            .send(cover.data);
    });

    app.get('/api/library/covers/status', async () => covers.status());
    app.post('/api/library/covers/regenerate', async (_request, reply) => {
        if (!covers.isEnabled()) {
            return reply.code(409).send({ error: 'Cover cache is disabled' });
        }
        return covers.regenerate();
    });
}
