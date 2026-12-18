/**
 * Outbound proxy guard: blocks private/loopback/link-local targets (SSRF),
 * re-validates redirect hops and caps response bodies.
 */

import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import net from 'node:net';
import { isPrivateAddress } from '@tanko/shared';

export { isPrivateAddress };

/** URL rejected by the SSRF guard: a bad client request (400), not an upstream failure (502). */
export class BlockedUrlError extends Error {}

/** Resolve a hostname and reject when ANY resolved address is private
 *  (a public name with one private A/AAAA record is still a rebinding probe). */
async function assertPublicHost(hostname: string): Promise<void> {
    // URL.hostname keeps IPv6 literals bracketed ([::1]) - net.isIP doesn't parse those
    const host = hostname.replace(/^\[(.+)\]$/, '$1');
    if (net.isIP(host) !== 0) {
        if (isPrivateAddress(host)) {
            throw new BlockedUrlError(`Blocked private address: ${host}`);
        }
        return;
    }
    let records: LookupAddress[];
    try {
        records = await dns.lookup(hostname, { all: true });
    } catch {
        throw new Error(`Cannot resolve host: ${hostname}`);
    }
    for (const { address } of records) {
        if (isPrivateAddress(address)) {
            throw new BlockedUrlError(`Blocked private address for ${hostname}: ${address}`);
        }
    }
}

export async function assertPublicHttpUrl(raw: string): Promise<URL> {
    let target: URL;
    try {
        target = new URL(raw);
    } catch {
        throw new BlockedUrlError(`Invalid URL: ${raw}`);
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw new BlockedUrlError('Only http(s) URLs are allowed');
    }
    await assertPublicHost(target.hostname);
    return target;
}

const MAX_REDIRECTS = 5;

/** fetch() that re-validates the target of every redirect hop against the
 *  private-range blocklist (redirect: 'manual' + explicit hop loop).
 *
 * NB: a TOCTOU remains between the dns.lookup here and undici's own
 * resolution at connect time (DNS rebinding) - accepted residual, see the
 * audit report. */
export async function fetchGuarded(raw: string, init: RequestInit = {}): Promise<Response> {
    let target = await assertPublicHttpUrl(raw);
    for (let hop = 0; ; hop++) {
        const headers = new Headers(init.headers);
        if (hop > 0 && headers.has('referer')) {
            // browser-like: after a hop, the Referer is the redirecting page's
            // origin - the caller's first-hop Referer (source URL) is preserved
            headers.set('referer', `${target.origin}/`);
        }
        const response = await fetch(target, { ...init, headers, redirect: 'manual', signal: init.signal });
        if (![301, 302, 303, 307, 308].includes(response.status)) {
            return response;
        }
        // release the socket before following the hop
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location) {
            return response;
        }
        if (hop >= MAX_REDIRECTS) {
            throw new Error('Too many redirects');
        }
        target = await assertPublicHttpUrl(new URL(location, target).href);
    }
}

export const IMAGE_SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox"
} as const;

const RASTER_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);

function sniffRasterType(body: Buffer): string | undefined {
    if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return 'image/png';
    }
    if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) {
        return 'image/jpeg';
    }
    if (body.length >= 6 && /^GIF8[79]a$/.test(body.subarray(0, 6).toString('ascii'))) {
        return 'image/gif';
    }
    if (body.length >= 12 && body.subarray(0, 4).toString('ascii') === 'RIFF' && body.subarray(8, 12).toString('ascii') === 'WEBP') {
        return 'image/webp';
    }
    if (body.length >= 2 && body.subarray(0, 2).toString('ascii') === 'BM') {
        return 'image/bmp';
    }
    if (body.length >= 12 && body.subarray(4, 8).toString('ascii') === 'ftyp' && /^avi[fs]$/.test(body.subarray(8, 12).toString('ascii'))) {
        return 'image/avif';
    }
    return undefined;
}

/** Shared image-proxy contract: refuse non-image bodies (hotlink-protection
 *  HTML served with a 200) and free the socket on refusal; cap the accepted body. */
export type ImageReadResult = { ok: true; contentType: string; body: Buffer } | { ok: false; status: number; contentType: string };

export async function readImageResponse(response: Response, maxBytes: number): Promise<ImageReadResult> {
    const contentType = (response.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
    if (!response.ok || (!RASTER_IMAGE_TYPES.has(contentType) && contentType !== 'image')) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, status: response.status, contentType };
    }
    const body = await readBodyCapped(response, maxBytes);
    if (contentType === 'image') {
        const sniffed = sniffRasterType(body);
        if (!sniffed) {
            return { ok: false, status: response.status, contentType };
        }
        return { ok: true, contentType: sniffed, body };
    }
    return { ok: true, contentType, body };
}

/** Read a response body as a Buffer, aborting as soon as maxBytes is exceeded. */
export async function readBodyCapped(response: Response, maxBytes: number): Promise<Buffer> {
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Response too large (${declared} bytes)`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    if (!response.body) {
        return Buffer.alloc(0);
    }
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.byteLength;
        if (total > maxBytes) {
            await response.body.cancel().catch(() => undefined);
            throw new Error('Response too large');
        }
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}
