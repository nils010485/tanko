/**
 * Parse an HTML string into a linkedom document. linkedom's parseHTML() return
 * type does not expose the document field, so the cast lives here, once, for
 * every consumer (request shim, native connectors).
 */
import { parseHTML } from 'linkedom';

export function parseDocument(html: string): Document {
    const { document } = parseHTML(html) as { document: Document };
    patchLinkedomDocument(document);
    return document;
}

const patchedPrototypes = new WeakSet<object>();

export function patchLinkedomDocument(document: Document): void {
    const prototype = (document.createElement?.('a') ?? document.querySelector?.('a'))?.constructor?.prototype as object | undefined;
    if (!prototype || patchedPrototypes.has(prototype)) {
        return;
    }
    patchedPrototypes.add(prototype);
    patchAnchorPathname(prototype);
    patchAnchorText(prototype);
}

/**
 * linkedom (0.18) does not implement `pathname` on <a> elements, unlike
 * every browser and jsdom. Connectors read `element.pathname` to build
 * manga/chapter ids, so without this patch every MadTheme-family source
 * silently yields `id: undefined` and crashes later at chapter listing.
 */
function patchAnchorPathname(prototype: object): void {
    defineAnchorProperty(prototype, 'pathname', {
        get(this: { getAttribute(name: string): string | null }) {
            const href = this.getAttribute('href') ?? '';
            if (!href) {
                return '';
            }
            try {
                return new URL(href, 'https://linkedom.invalid').pathname;
            } catch {
                return href;
            }
        }
    });
}

/**
 * linkedom (0.18) does not implement `text` on <a> elements either, unlike
 * browsers/jsdom. Many legacy connectors read `element.text` for titles
 * (WordPressMadara family, MangaKatana, ...) and crash with
 * "Cannot read properties of undefined (reading 'replace')" without it.
 */
function patchAnchorText(prototype: object): void {
    defineAnchorProperty(prototype, 'text', {
        get(this: { textContent: string | null }) {
            return this.textContent ?? '';
        },
        set(this: { textContent: string | null }, value: string) {
            this.textContent = value;
        }
    });
}

function defineAnchorProperty(prototype: object, name: string, descriptor: PropertyDescriptor): void {
    if (name in prototype) {
        return;
    }
    Object.defineProperty(prototype, name, { ...descriptor, configurable: true });
}
