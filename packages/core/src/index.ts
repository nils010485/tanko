// Public surface: only what server/tests actually import from the package
// root - internal modules use relative paths (see each shim/module).
export {
    CONNECTOR_OVERRIDES,
    createEngine,
    getConnectorPool,
    getVendorDirectory,
    loadConnectors,
    VENDOR_PATH
} from './engine.js';
export { withAbortScope } from './shims/abort-scope.js';
export type { BrowserProxy, BrowserStatus } from './shims/browser.js';
export { browserStatus, checkBrowser, closeBrowser, isAntiBotShell, setBrowserProxy } from './shims/browser.js';
export { HeadlessRequest, HostGate, randomUserAgent, retryAfterMs } from './shims/request.js';
export { createComicInfoXML } from './shims/storage.js';
export { LegacySourceAdapter } from './sources/legacy-adapter.js';
export { normalizeAsuraPath } from './sources/native/asurascans.js';
export { reloadOverrides } from './sources/native/config.js';
export { MadaraConnector } from './sources/native/madara.js';
export { MangastreamConnector } from './sources/native/mangastream.js';
export { SourceRegistry } from './sources/registry.js';
export type {
    ChapterInfo,
    ChapterOptions,
    DiscoveryItem,
    DiscoveryMethods,
    DiscoveryOptions,
    HealthResult,
    MangaInfo,
    PageList,
    SourceAdapter
} from './sources/types.js';
export { NOT_IN_BROWSER_MODE, SourceError } from './sources/types.js';
