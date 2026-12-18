/**
 * Headless replacement for Engine.Storage: the server owns downloads and the
 * catalog cache, so the legacy engine only receives its settings handle.
 */

import type { HeadlessSettings } from './settings.js';

export function createComicInfoXML(mangaName: string, chapterName: string, pageCount: number): string {
    const escapeXml = (text: unknown) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `<?xml version="1.0" encoding="utf-8"?>
<ComicInfo xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <Series>${escapeXml(mangaName)}</Series>
  <Title>${escapeXml(chapterName)}</Title>
  <PageCount>${pageCount}</PageCount>
  <LanguageISO>en</LanguageISO>
  <Manga>Yes</Manga>
</ComicInfo>`;
}

export class HeadlessStorage {
    readonly settings: HeadlessSettings;

    constructor(settings: HeadlessSettings) {
        this.settings = settings;
    }
}
