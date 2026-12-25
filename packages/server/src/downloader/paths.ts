/**
 * Path & naming helpers - keep the same on-disk layout as Hakuneko:
 *   <base>/<Source label>/<Manga title>/<Chapter title>/{01.jpg,...}   (folder)
 *   <base>/<Source label>/<Manga title>/<Chapter title>.cbz            (cbz)
 * With directoryLayout 'series', the source level is dropped so downloads
 * complete an existing flat library:
 *   <base>/<Manga title>/<Chapter title>.cbz
 */
import fs from 'node:fs';
import path from 'node:path';

import { parseChapterNumber } from '../import/scanner.js';

const MAX_FILENAME_BYTES = 200;

export function sanitizeName(name: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping C0/C1 control characters is the whole point of this sanitizer
    let result = String(name).replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
    if (process.platform.startsWith('win')) {
        result = result.replace(/[\\/:*?"<>|]/g, '');
    } else if (process.platform.startsWith('darwin')) {
        result = result.replace(/[/:]/g, '');
    } else {
        result = result.replace(/[/]/g, '');
    }
    result = result
        .replace(/^\.+/, '')
        .replace(/[.\s]+$/g, '')
        .trim();
    if (!result) {
        return 'untitled';
    }
    if (Buffer.byteLength(result, 'utf8') > MAX_FILENAME_BYTES) {
        let truncated = '';
        let bytes = 0;
        for (const char of result) {
            const len = Buffer.byteLength(char, 'utf8');
            if (bytes + len > MAX_FILENAME_BYTES) {
                break;
            }
            truncated += char;
            bytes += len;
        }
        result = truncated.replace(/[.\s]+$/g, '').trim();
    }
    return result || 'untitled';
}

export interface ChapterPaths {
    /** Directory for 'folder' format (also the parent of the .cbz file). */
    directory: string;
    /** Target file for 'cbz' format. */
    cbzFile: string;
    /** Already-present output for this chapter under an accepted naming variant
     *  (e.g. « Chapter 2.cbz » for « Chapter 2 - Let Her Go!.cbz »). */
    existing?: string;
}

export type DirectoryLayout = 'source' | 'series';

/**
 * Normalize a source chapter title to the conventional file name:
 * ' Ch.107' / 'Ch 12' -> 'Chapter 107' / 'Chapter 12' ('Chapter 12' unchanged).
 */
function normalizeChapterTitle(title: string): string {
    return title.trim().replace(/^ch[\s.]*(?=\d)/i, 'Chapter ');
}

/**
 * Accepted file names for one chapter: the (normalized) full title, plus the
 * short « Chapter <number> » form - sources suffix chapter names with titles
 * (« Ch.2 - Let Her Go! ») while an existing library usually stores the bare
 * number, and both spellings mean the same chapter on disk.
 */
export function chapterFileNames(chapterTitle: string): string[] {
    const normalized = sanitizeName(normalizeChapterTitle(chapterTitle));
    const names = [normalized];
    // legacy spelling straight from the source (« Ch.01 »), for files written
    // before the normalization landed - without it they'd look missing
    const raw = sanitizeName(chapterTitle.trim());
    if (raw && raw !== normalized && !names.includes(raw)) {
        names.push(raw);
    }
    const match = normalized.match(/^Chapter\s+(\d+(?:\.\d+)?)/i) || normalized.match(/^(\d+(?:\.\d+)?)/);
    const number = match?.[1];
    if (number) {
        // padded and unpadded spellings: a library written by another tool
        // may use « Chapter 1 » where the source says « Ch.001 »
        const variants = [`Chapter ${number}`, `Chapter ${Number(number)}`, `Ch.${number}`, `Ch.${Number(number)}`];
        for (const variant of variants) {
            if (variant !== normalized && !names.includes(variant)) {
                names.push(variant);
            }
        }
    }
    return names;
}

/** Resolve the series folder: keep the exact sanitized spelling, but accept
 *  a folder spelled with the other apostrophe - sources title series with a
 *  typographic « Can’t » while NAS folders are usually ASCII « Can't » (and
 *  vice versa). Downloads, counts and deletions then share the real folder. */
export function resolveSeriesDirectory(directory: string, isOwned?: (directory: string) => boolean): string {
    if (fs.existsSync(directory)) {
        return directory;
    }
    for (const variant of [directory.replaceAll('’', "'"), directory.replaceAll("'", '’')]) {
        if (variant !== directory && fs.existsSync(variant)) {
            return variant;
        }
    }
    // last resort: a sibling folder whose name differs only by case or
    // punctuation (« Into the light once again » on disk for a source titled
    // « Into the Light, Once Again ») - without it the disk pass scans a
    // folder that does not exist and local chapters stay invisible.
    // `isOwned` rejects candidates another entry owns, so two entries never
    // converge on one folder through a spelling variant.
    const parent = path.dirname(directory);
    const wanted = directoryKey(path.basename(directory));
    try {
        for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
            if ((entry.isDirectory() || entry.isSymbolicLink()) && directoryKey(entry.name) === wanted) {
                const candidate = path.join(parent, entry.name);
                if (!isOwned?.(candidate)) {
                    return candidate;
                }
            }
        }
    } catch {
        // parent folder missing too: keep the configured spelling
    }
    return directory;
}
/** Loose comparison key for folder lookup: lowercase letters/digits only, so
 *  case and punctuation differences (comma, colon, extra spaces…) don't
 *  prevent matching an existing series folder. */
export function directoryKey(name: string): string {
    return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

export function chapterPaths(
    baseDirectory: string,
    sourceLabel: string,
    mangaTitle: string,
    chapterTitle: string,
    layout: DirectoryLayout = 'source',
    /** Explicit series directory (a stored library.directory) overriding the
     *  layout-derived path, so downloads keep completing the entry's own
     *  folder even after a source migration or a layout change. */
    seriesDirOverride?: string,
    /** Ownership predicate rejecting loose folder matches (see
     *  resolveSeriesDirectory). */
    isOwned?: (directory: string) => boolean
): ChapterPaths {
    const seriesDir = resolveSeriesDirectory(
        seriesDirOverride ??
            (layout === 'series'
                ? path.join(baseDirectory, sanitizeName(mangaTitle))
                : path.join(baseDirectory, sanitizeName(sourceLabel), sanitizeName(mangaTitle))),
        isOwned
    );
    const names = chapterFileNames(chapterTitle);
    // write the canonical short spelling whenever the chapter number is
    // known: sources suffix their titles (« Ch.179 - Chapter 179 », « Vol.1
    // Ch.1.2 - Labyrinth », « Chapter 186 - {S3 START} ») while the bare
    // unpadded number is the conventional library file name
    const wanted = parseChapterNumber(chapterTitle);
    const chapterName = wanted !== null ? `Chapter ${wanted}` : (names[0] ?? sanitizeName(chapterTitle));
    let existing: string | undefined;
    for (const name of names) {
        if (fs.existsSync(path.join(seriesDir, `${name}.cbz`))) {
            existing = path.join(seriesDir, `${name}.cbz`);
            break;
        }
        if (isNonEmptyDirectory(path.join(seriesDir, name))) {
            existing = path.join(seriesDir, name);
            break;
        }
    }
    // robust fallback: any entry of the series folder whose parsed chapter
    // number equals the wanted one (« <manga> - Ch.161 », « Ch.0161 », « 0,5 »…).
    // A « v2 » suffix replaces the original chapter, so the highest version wins.
    if (!existing) {
        if (wanted !== null) {
            let best: { entry: string; version: number } | undefined;
            for (const entry of listChapterEntries(seriesDir)) {
                const stem = entry.replace(/\.cbz$/i, '');
                if (parseChapterNumber(stem) !== wanted) {
                    continue;
                }
                const versionMatch = stem.match(/(?:^|[\s._-])v(?:er(?:sion)?)?[\s._-]*(\d+)\s*$/i);
                const version = versionMatch ? Number(versionMatch[1]) : 0;
                if (!best || version > best.version) {
                    best = { entry, version };
                }
            }
            if (best) {
                existing = path.join(seriesDir, best.entry);
            }
        }
    }
    return {
        directory: path.join(seriesDir, chapterName),
        cbzFile: path.join(seriesDir, `${chapterName}.cbz`),
        existing
    };
}

/** mime sniff → file extension, most specific first ('image/' is the catch-all). */
const MIME_EXTENSIONS: Array<[string, string]> = [
    ['image/webp', '.webp'],
    ['image/jpeg', '.jpg'],
    ['image/png', '.png'],
    ['image/gif', '.gif'],
    ['image/bmp', '.bmp'],
    ['image/avif', '.avif'],
    ['image/', '.img']
];

export function pageFileName(index: number, mimeType: string, leadingZeroes: number): string {
    const fileName = String(index).padStart(leadingZeroes, '0');
    const extension = MIME_EXTENSIONS.find(([mime]) => Boolean(mimeType) && mimeType.indexOf(mime) > -1);
    return fileName + (extension ? extension[1] : '.bin');
}

interface MimeSignature {
    mime: string;
    /** Offset of the signature inside the file. */
    offset: number;
    /** The data must be longer than this many bytes (mirrors the legacy checks). */
    minLength: number;
    bytes: number[];
}

/** Magic-byte signatures, in detection order (first match wins). */
const SIGNATURES: Array<MimeSignature & { prefix?: number[] }> = [
    { mime: 'image/webp', offset: 8, minLength: 11, bytes: [0x57, 0x45, 0x42, 0x50], prefix: [0x52, 0x49, 0x46, 0x46] }, // RIFF....WEBP
    { mime: 'image/jpeg', offset: 0, minLength: 3, bytes: [0xff, 0xd8, 0xff] },
    { mime: 'image/png', offset: 0, minLength: 3, bytes: [0x89, 0x50, 0x4e, 0x47] }, // \x89PNG
    { mime: 'image/gif', offset: 0, minLength: 3, bytes: [0x47, 0x49, 0x46] }, // GIF
    { mime: 'image/bmp', offset: 0, minLength: 2, bytes: [0x42, 0x4d] }, // BM
    { mime: 'image/avif', offset: 4, minLength: 11, bytes: [0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66] }, // ftypavif
    { mime: 'image/avif', offset: 4, minLength: 11, bytes: [0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73] }, // ftypavis
    { mime: 'image/avif', offset: 4, minLength: 11, bytes: [0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31] } // ftypmif1
];

/** Detect the real mime type from the file signature (like legacy Storage._applyRealMime). */
export function detectMime(data: Uint8Array, fallback: string): string {
    for (const signature of SIGNATURES) {
        const prefixOk = !signature.prefix || signature.prefix.every((byte, index) => data[index] === byte);
        const matches = data.length > signature.minLength && prefixOk && signature.bytes.every((byte, index) => data[signature.offset + index] === byte);
        if (matches) {
            return signature.mime;
        }
    }
    return fallback || 'application/octet-stream';
}

/** True when a chapter output already exists on disk under any accepted name.
 *  In 'img' mode, a partially downloaded chapter (interrupted mid-chapter) must
 *  NOT count as existing: pass the expected page count so a short directory is
 *  treated as missing and re-downloaded. Without it, any non-empty directory
 *  counts (callers that don't know the page count). */
export function outputExists(paths: ChapterPaths, format: 'img' | 'cbz', expectedPages?: number): boolean {
    if (paths.existing) {
        // an interrupted chapter found under an alternate name is still
        // incomplete: only a full page count (or a CBZ) proves completion
        if (expectedPages === undefined || /\.cbz$/i.test(paths.existing)) {
            return true;
        }
        return countChapterFiles(paths.existing) >= expectedPages;
    }
    if (format === 'cbz') {
        return fs.existsSync(paths.cbzFile);
    }
    return countChapterFiles(paths.directory) >= (expectedPages ?? 1);
}

function countChapterFiles(directory: string): number {
    try {
        return fs.readdirSync(directory, { withFileTypes: true }).filter(entry => !entry.name.startsWith('.') && entry.isFile()).length;
    } catch {
        return 0;
    }
}

/** A regular file carrying the chapter name must not crash the scan (ENOTDIR). */
function isNonEmptyDirectory(directory: string): boolean {
    try {
        return fs.statSync(directory).isDirectory() && fs.readdirSync(directory).some(entry => !entry.startsWith('.'));
    } catch {
        return false;
    }
}
/**
 * Chapter entries of a series folder on disk: CBZ files plus image-folder
 * chapters (sub-directories), dot-files excluded. Empty when the folder is
 * missing. Purely local - no source involved.
 */
export function listChapterEntries(seriesDirectory: string): string[] {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(seriesDirectory, { withFileTypes: true });
    } catch {
        return [];
    }
    return entries
        .filter(entry => !entry.name.startsWith('.') && ((entry.isFile() && entry.name.toLowerCase().endsWith('.cbz')) || entry.isDirectory()))
        .map(entry => entry.name);
}

/**
 * Chapter count of a series folder on disk - used to display counts for
 * entries whose chapters were never registered in the database.
 */
export function countLocalChapters(seriesDirectory: string): number {
    return listChapterEntries(seriesDirectory).length;
}
