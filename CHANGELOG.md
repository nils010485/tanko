# Changelog

## v0.10.0

### Discover

- Browse recent chapter releases and newly added series in two optional tabs. MangaDex is the first supported source. Turn either tab off in **Settings > General**.
- Filter loaded titles by source, language and genre, exclude genres or hide followed series. Switch between grid and list views and open chapters or follow a title without leaving Discover.
- Load feeds on demand, cache source pages for ten minutes and share concurrent requests. Keep search available when a feed fails or is disabled.

## v0.9.1

### Setup wizard

- Replaced the read-only OIDC configuration form with the instance’s actual sign-in status and a link to the [GitHub setup guide](https://github.com/nils010485/tanko/blob/main/docs/setup.md#single-sign-on). The Access step no longer asks for provider details or blocks progress on input validation. Authentication remains server-managed.
- Updated the English and French copy and the setup guide. Removed obsolete OIDC form labels and validation messages.
- Reused dashboard switches for adult-source filtering and automatic downloads. Added rounded checkboxes and highlighted selected source rows, with native controls in forced-colors mode.
- Restored dark text on orange primary buttons, including **Continue**, on desktop and mobile, both at rest and on hover.

## v0.9.0

### Setup and documentation

- New installations open a six-step [setup wizard](docs/setup.md#first-run). Choose interface and chapter languages, review access, select sources, set storage and chapter format, configure checks and automatic downloads, then review and edit before saving. Finish or skip to dismiss it. Existing installations are not interrupted. Reopen it from **Settings > General > Run setup again**.
- The English and French wizard previews interface language changes before saving, animates the layered kitsune mascot and respects reduced-motion preferences. Storage validation checks for a writable, accessible directory without moving existing files.
- Choose all active sources or a searchable allowlist for global searches. Individual source searches, imports and failover are unaffected. `GET` and `PATCH /api/settings` expose `globalSearchSourceIds`; an empty array restores all visible sources.
- `GET /api/bootstrap` reports `setupPending`. Completing or skipping setup calls the protected `POST /api/settings/setup/complete` endpoint. SQLite keeps this state across restarts and browsers.
- The Access step reports OIDC status and guides administrators through the environment variables and callback URL. It does not activate SSO or collect live secrets. Authentication remains server-managed.
- Reorganized the [README](README.md) around the logo, Library, Docker quickstart, Discover and Tasks. Moved detailed configuration, storage, imports, deployment and development instructions into [setup](docs/setup.md) and [development](docs/development.md) guides.
- Updated the dashboard capture workflow for bootstrap, source selection and keyboard search. Regenerated Library, Discover and Tasks screenshots. Refreshed the bilingual project website with the kitsune logo, dusk backdrop, dashboard previews and Docker instructions.

### Dashboard and search

- Introduced the kitsune logo, dusk artwork, Inter typography and a redesigned sign-in page, sidebar and mobile navigation. Improved focus handling, keyboard navigation, dialogs, loading states, notifications and English/French labels.
- Reworked Library cards, list and compact grid, filters, sorting, chapter counts, progress and action controls. Card actions are visible by default. Adjusted narrow-screen layouts and date refreshes.
- Rebuilt Discover around one-source and multi-source search, keyboard-selectable history, clear and stop controls, source selection, result counts, comparison and follow actions. Search summaries distinguish empty, unavailable and language-filtered results.
- Shared Unicode title normalization and scoring between the server and dashboard. Rank exact, prefix, phrase and word matches ahead of weaker results; handle Latin accents, punctuation, numeric suffixes and unspaced Japanese or Chinese text. Group weaker matches under **Other results** when sorting by relevance.
- Deduplicate each source's results by manga ID, filter by language and rank before applying result limits. Merge normalized titles across sources in a stable order, preferring native connectors while retaining alternatives. Sort by relevance, title or source count. Accept more regional and script language tags.
- Load secondary views and the French dictionary on demand. Share source-list requests, retry failed bootstrap loads and avoid overlapping polls. Update download progress in place and reduce redundant refreshes across Library, Series, Activity, Downloads, Import, Sources, Settings and Tasks. Cancel obsolete chapter requests and clean up timers and listeners.

### Downloads, storage and library

- Stream uncompressed CBZ entries to a `.part` file instead of buffering the chapter. Include `ComicInfo.xml`, check the ZIP directory and page count before renaming, and clean up interrupted writes. Remove superseded image folders after successful conversion.
- Reject empty or non-image page bodies even when headers advertise images. Tighten PNG and WebP signature checks, recognize additional AVIF signatures, propagate cancellation through page requests and throttle waits, and prune stale per-domain rate-limit entries.
- Batch queue changes, associate existing jobs with library entries, distinguish queued chapters from completed jobs and publish status changes. Validate job IDs, index entry/chapter lookups and cancel active downloads on shutdown.
- Strip leading dots and limit generated names to 200 UTF-8 bytes. Recognize `Ch12` and accented episode labels when parsing chapter numbers. Avoid reusing another series' folder when names differ only by punctuation or case.
- Bound import searches, batch scanned rows and improve pending-match accounting and directory selection. Prevent overlapping disk rescans and reduce repeated filesystem work during cleanup, reconciliation and disk-usage calculations.
- Merge duplicate Asura chapter IDs without losing recorded paths or download dates. Reconcile chapter and job records when IDs change and avoid marking downloaded chapters as queued.
- Make source migration and snapshot updates transactional. Recheck the entry before applying results, preserve known downloads, cancel obsolete jobs, clear failed jobs and retain up to three snapshots per entry. Block rollback during pending downloads and require an explicit boolean for rematch confirmation.
- Coordinate automatic and manual failover probes, respect cooldowns and avoid applying stale results. Update outage counters atomically and narrow stalled-series queries.
- Skip paused or hidden entries on scheduled retries, guard against overlapping or stopped runs, validate schedule changes and notify on newly found retry results. Cap Discord messages at 2,000 characters and log unsuccessful webhook responses.
- Read cover images from folders or ZIP entries with size checks rather than loading entire archives. Stop stale generation work, support conditional cover requests and share concurrent image fetches.

### Sources and runtime

- Fixed DrakeScans pagination around locked rows, MagaPoke RSS links and titles, MangaHanta AJAX chapter lists, KuManga duplicate links, Madara relative images and asset filtering, and MangaDex duplicate results and language checks.
- Bounded ComicK pagination and artwork caching per connector. Improved Tappytoon initialization and header refresh, KuManga cookie handling, FoolSlide and HeavenManga origin checks, and native request headers, retries, timeouts and response cleanup.
- Stage and validate HakuNeko updates before swapping directories, preserve bundled overrides and attempt recovery on a failed swap. Source packs now require a commit-pinned URL or expected SHA-256 digest; limit downloads to 5 MiB and clean up failed writes.
- Propagate aborts to global searches, connector workers and script requests. Recycle workers that do not stop, time-limit source routes and record failed health checks instead of letting exceptions escape. Reuse DOM patches and load legacy helper libraries lazily.
- Coordinate Chromium startup and disconnects, clean stale profiles asynchronously, restore display state and close unused pages. Bound retained browser sessions by origin and evict least-recently-used pages. Disable automatic Turnstile handling in the browser launcher.
- Reuse HTTP/2 tunnel sessions within each proxy runtime. Handle aborted handshakes, closed sockets, idle connections and proxy disposal.
- Share concurrent catalog, chapter and search loads, normalize language cache keys and reuse searchable titles. Apply byte budgets to image caches (`TANKO_IMAGE_CACHE_BYTES`, 128 MiB; `TANKO_PAGE_CACHE_BYTES`, 64 MiB) and limit concurrent image requests per host.
- Bound SQLite page and prepared-statement caches, configure busy handling and use savepoints for nested transactions. Add indexes for chapters, snapshots and activity. Prune activity in batches and tolerate malformed event parameters.
- Ping WebSocket clients, disconnect unresponsive or heavily buffered peers and clean up sockets, background jobs and cover work on shutdown.

### Access and request handling

- Persist revoked OIDC session hashes across restarts, expire old revocations, refresh discovery metadata, share signing-key fetches and retry verification after key rotation. Check callback state on provider errors.
- Support `PUBLIC_URL` and comma-separated `ALLOWED_HOSTS` alongside the OIDC public hostname. Compare API tokens using a timing-safe check for equal-length values.
- Check redirect destinations, including protocol-relative URLs and IPv6 zone identifiers. Strip credentials on cross-origin redirects, restrict browser-backed connector requests and bound response bodies and interprocess messages.

### Packaging and tests

- Restored Linux ARM64 libc targets for Lightning CSS in the lockfile. Install runtime packages without recommended extras and set `MALLOC_ARENA_MAX=2` in Docker to limit native memory fragmentation.
- Added dashboard search tests and regression coverage for setup state, global search, connector parsing, request handling, streaming archives, cache limits, duplicate chapters, filenames and image validation. Replaced timestamp-based chapter IDs in the staleness test with a deterministic counter.

## v0.8.3

- Overrode `linkedom` to use `htmlparser2` 11 and consolidated `domutils` on 4.1.2 in the lockfile. This release changed dependencies only.

## v0.8.2

- Added a production Compose initialization step to migrate root-owned data and check write access before Tanko starts as `node`. Enabled `init` to reap orphaned browser processes.
- Fixed Sushi Scans page extraction when the reader global is unavailable and sent the chapter URL as the image request referrer.
- Probe Chromium sandbox support at startup instead of forcing a Docker-wide override. Report browser availability, backend, sandbox status and launch errors in startup diagnostics and `/health`.
- Clean up Xvfb after failed launches, restore the previous display, remove abandoned Chrome profiles and use isolated-world execution by default.
- Distinguish blocked or challenge pages from other HTML returned instead of images. Keep the Discover source menu opaque.
- Added regression tests for Chromium startup, sandbox selection, proxy behavior, Sushi Scans, page diagnostics and deployment configuration.
