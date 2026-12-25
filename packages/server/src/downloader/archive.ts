import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { createComicInfoXML } from '@tanko/core';
import type JSZip from 'jszip';
import type { EventBus } from '../ws.js';
import type { ChapterPaths } from './paths.js';

export const CBZ_MEMORY_GUARD_BYTES = 200 * 1024 * 1024;

interface ZipEntryMeta {
    nameBytes: Buffer;
    crc32: number;
    size: number;
    localHeaderOffset: number;
}

export class StreamingCbzWriter {
    private readonly partFile: string;
    private readonly entries: ZipEntryMeta[] = [];
    private fh: fs.promises.FileHandle | null = null;
    private offset = 0;

    constructor(readonly paths: ChapterPaths) {
        this.partFile = `${paths.cbzFile}.part`;
    }

    async appendFile(name: string, data: Uint8Array): Promise<void> {
        if (!this.fh) {
            await fs.promises.mkdir(path.dirname(this.partFile), { recursive: true });
            this.fh = await fs.promises.open(this.partFile, 'w');
        }
        const nameBytes = Buffer.from(name, 'utf8');
        const crc = zlib.crc32(data) >>> 0;
        const size = data.byteLength;
        const localHeaderOffset = this.offset;

        const header = Buffer.allocUnsafe(30 + nameBytes.length);
        header.writeUInt32LE(0x04034b50, 0); // local file header signature
        header.writeUInt16LE(20, 4); // version needed to extract (2.0)
        header.writeUInt16LE(0x0800, 6); // general purpose bit flag: UTF-8 filename
        header.writeUInt16LE(0, 8); // compression method: STORE
        header.writeUInt16LE(0, 10); // mod time
        header.writeUInt16LE(0, 12); // mod date
        header.writeUInt32LE(crc, 14);
        header.writeUInt32LE(size, 18); // compressed size
        header.writeUInt32LE(size, 22); // uncompressed size
        header.writeUInt16LE(nameBytes.length, 26);
        header.writeUInt16LE(0, 28); // extra field length
        nameBytes.copy(header, 30);

        await writeAll(this.fh, header);
        if (size > 0) {
            await writeAll(this.fh, data);
        }
        this.offset += header.length + size;
        this.entries.push({ nameBytes, crc32: crc, size, localHeaderOffset });
    }

    async finalize(mangaTitle: string, chapterTitle: string, pageCount: number): Promise<void> {
        try {
            await this.appendFile('ComicInfo.xml', Buffer.from(createComicInfoXML(mangaTitle, chapterTitle, pageCount), 'utf8'));
            if (!this.fh) {
                throw new Error('aucune entrée écrite');
            }
            const cdOffset = this.offset;
            const cdChunks: Buffer[] = [];
            let cdSize = 0;
            for (const entry of this.entries) {
                const record = Buffer.allocUnsafe(46 + entry.nameBytes.length);
                record.writeUInt32LE(0x02014b50, 0); // central directory header signature
                record.writeUInt16LE(20, 4); // version made by
                record.writeUInt16LE(20, 6); // version needed
                record.writeUInt16LE(0x0800, 8); // UTF-8 flag
                record.writeUInt16LE(0, 10); // STORE
                record.writeUInt16LE(0, 12); // mod time
                record.writeUInt16LE(0, 14); // mod date
                record.writeUInt32LE(entry.crc32, 16);
                record.writeUInt32LE(entry.size, 20);
                record.writeUInt32LE(entry.size, 24);
                record.writeUInt16LE(entry.nameBytes.length, 28);
                record.writeUInt16LE(0, 30); // extra len
                record.writeUInt16LE(0, 32); // comment len
                record.writeUInt16LE(0, 34); // disk start
                record.writeUInt16LE(0, 36); // internal attrs
                record.writeUInt32LE(0, 38); // external attrs
                record.writeUInt32LE(entry.localHeaderOffset, 42);
                entry.nameBytes.copy(record, 46);
                cdChunks.push(record);
                cdSize += record.length;
            }
            const eocd = Buffer.allocUnsafe(22);
            eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
            eocd.writeUInt16LE(0, 4); // disk number
            eocd.writeUInt16LE(0, 6); // central directory disk
            eocd.writeUInt16LE(this.entries.length, 8);
            eocd.writeUInt16LE(this.entries.length, 10);
            eocd.writeUInt32LE(cdSize, 12);
            eocd.writeUInt32LE(cdOffset, 16);
            eocd.writeUInt16LE(0, 20); // comment length
            cdChunks.push(eocd);

            await writeAll(this.fh, Buffer.concat(cdChunks, cdSize + 22));
            await this.fh.close();
            this.fh = null;

            const entries = await countZipEntriesAsync(this.partFile, 'ComicInfo.xml');
            if (entries !== pageCount) {
                throw new Error(`archive incohérente : ${entries}/${pageCount} pages`);
            }
            await fs.promises.rename(this.partFile, this.paths.cbzFile);
        } catch (error) {
            await this.abort();
            throw new Error(`CBZ invalide après écriture : ${(error as Error).message}`);
        }
    }

    async abort(): Promise<void> {
        if (this.fh) {
            await this.fh.close().catch(() => undefined);
            this.fh = null;
        }
        await fs.promises.unlink(this.partFile).catch(() => undefined);
    }
}

async function writeAll(fh: fs.promises.FileHandle, data: Uint8Array): Promise<void> {
    let written = 0;
    while (written < data.byteLength) {
        const res = await fh.write(data, written, data.byteLength - written);
        written += res.bytesWritten;
    }
}

/** Memory guard tripped: write every buffered zip entry to the img directory
 *  and drop the archive; the rest of the chapter lands on disk directly. */
export async function spillArchiveToDirectory(events: EventBus, zip: JSZip, paths: ChapterPaths, jobId: number): Promise<void> {
    events.publishLog({
        level: 'warn',
        category: 'system',
        code: 'system.cbzBudget',
        params: { jobId },
        message: `Chapter exceeds the in-memory CBZ budget - saved as an image folder instead (job #${jobId})`
    });
    await fs.promises.mkdir(paths.directory, { recursive: true });
    for (const file of Object.values(zip.files)) {
        if (!file.dir) {
            await fs.promises.writeFile(path.join(paths.directory, file.name), await file.async('nodebuffer'));
        }
    }
}

export async function finalizeCbz(zip: JSZip, paths: ChapterPaths, mangaTitle: string, chapterTitle: string, pageCount: number): Promise<void> {
    zip.file('ComicInfo.xml', createComicInfoXML(mangaTitle, chapterTitle, pageCount));
    await fs.promises.mkdir(path.dirname(paths.cbzFile), { recursive: true });
    const partFile = `${paths.cbzFile}.part`;
    try {
        await pipeline(zip.generateNodeStream({ compression: 'STORE', streamFiles: true }), fs.createWriteStream(partFile));
        const entries = await countZipEntriesAsync(partFile, 'ComicInfo.xml');
        if (entries !== pageCount) {
            throw new Error(`archive incohérente : ${entries}/${pageCount} pages`);
        }
        await fs.promises.rename(partFile, paths.cbzFile);
    } catch (error) {
        await fs.promises.unlink(partFile).catch(() => undefined);
        throw new Error(`CBZ invalide après écriture : ${(error as Error).message}`);
    }
}

export async function countZipEntriesAsync(file: string, ...exclude: string[]): Promise<number> {
    const fh = await fs.promises.open(file, 'r');
    try {
        const size = (await fh.stat()).size;
        const tailLength = Math.min(size, 22 + 0xffff);
        const tail = Buffer.allocUnsafe(tailLength);
        if (tailLength > 0) {
            await fh.read(tail, 0, tailLength, size - tailLength);
        }
        const { entryCount, directoryOffset, directorySize } = parseEocd(tail);
        if (directoryOffset + directorySize > size) {
            throw new Error('central directory hors fichier');
        }
        const directory = Buffer.allocUnsafe(directorySize);
        if (directorySize > 0) {
            await fh.read(directory, 0, directorySize, directoryOffset);
        }
        return parseCentralDirectoryCount(directory, entryCount, exclude);
    } finally {
        await fh.close().catch(() => undefined);
    }
}

/** Count a zip's file entries by reading its central directory directly
 *  (EOCD at the tail, then the directory chunk itself): a few KB read
 *  instead of the whole archive. Any structural surprise throws - the
 *  caller treats that as a corrupt file. */
export function countZipEntries(file: string, ...exclude: string[]): number {
    const fd = fs.openSync(file, 'r');
    try {
        const size = fs.fstatSync(fd).size;
        const tailLength = Math.min(size, 22 + 0xffff);
        const tail = Buffer.allocUnsafe(tailLength);
        if (tailLength > 0) {
            fs.readSync(fd, tail, 0, tailLength, size - tailLength);
        }
        const { entryCount, directoryOffset, directorySize } = parseEocd(tail);
        if (directoryOffset + directorySize > size) {
            throw new Error('central directory hors fichier');
        }
        const directory = Buffer.allocUnsafe(directorySize);
        if (directorySize > 0) {
            fs.readSync(fd, directory, 0, directorySize, directoryOffset);
        }
        return parseCentralDirectoryCount(directory, entryCount, exclude);
    } finally {
        fs.closeSync(fd);
    }
}

function parseEocd(tail: Buffer): { entryCount: number; directoryOffset: number; directorySize: number } {
    const tailLength = tail.length;
    for (let pos = tailLength - 22; pos >= 0; pos--) {
        if (tail.readUInt32LE(pos) === 0x06054b50 && tail.readUInt16LE(pos + 20) === tailLength - pos - 22) {
            return {
                entryCount: tail.readUInt16LE(pos + 10),
                directoryOffset: tail.readUInt32LE(pos + 16),
                directorySize: tail.readUInt32LE(pos + 12)
            };
        }
    }
    throw new Error('enregistrement EOCD introuvable');
}

function parseCentralDirectoryCount(directory: Buffer, entryCount: number, exclude: string[]): number {
    let count = 0;
    let seen = 0;
    let pos = 0;
    const directorySize = directory.length;
    while (pos + 46 <= directorySize) {
        if (directory.readUInt32LE(pos) !== 0x02014b50) {
            throw new Error('central directory corrompu');
        }
        const nameLength = directory.readUInt16LE(pos + 28);
        const name = directory.toString('utf8', pos + 46, pos + 46 + nameLength);
        if (!name.endsWith('/') && !exclude.includes(name)) {
            count++;
        }
        seen++;
        pos += 46 + nameLength + directory.readUInt16LE(pos + 30) + directory.readUInt16LE(pos + 32);
    }
    if (seen !== entryCount) {
        throw new Error(`central directory incohérent : ${seen}/${entryCount} entrées`);
    }
    return count;
}
