# Tanko setup and settings

Start with the [Docker quickstart](../README.md#run-with-docker). The example publishes port 8080 on the host's loopback interface. Without authentication, anyone who can reach Tanko can manage the library.

## First run

New installations open the wizard automatically. Existing installations skip it. Choose **Skip setup** on the first screen to use the current settings.

1. **Languages:** Choose English or French for the dashboard. Leave chapter languages unchecked to include all languages.
2. **Access:** Keep Tanko private, protect it upstream or follow the [SSO guide](#single-sign-on). The wizard does not configure a live identity provider or store OIDC credentials.
3. **Sources:** Use all active sources or select an allowlist for global searches only. The allowlist does not restrict individual source searches, imports or failover. Adult-source visibility is a separate setting.
4. **Storage:** Pick a writable folder as seen by Tanko and choose CBZ archives or loose images.
5. **Tracking:** Set the check frequency and decide whether to download new chapters automatically.
6. **Review:** Revisit any choice before saving. Save or discard pending settings changes before selecting **Settings > General > Run setup again**.

In **Discover**, search for a title, compare the available sources and follow a series. Check **Library** for new chapters and **Downloads** for queued jobs and retries.

## Storage and imports

The example mounts `./data` at `/data`. Keep it persistent: it holds `tanko.db` (library, queue, schedule and server settings), engine settings and synced connectors. Downloads also use this location unless you select another folder. Back up the data directory and any separate library with Tanko stopped.

For a separate library, mount a writable host directory such as `/srv/manga:/biblio` and set **Settings > Downloads > Storage folder** to `/biblio`, not `/srv/manga`. Point your reader at the same library. Changing the setting is not a file move.

**Import** can preview a folder, match series against sources and mark chapters already on disk as downloaded. Importing a different folder adopts it for future downloads. For unattended imports, set `IMPORT_PATH` to the mounted path; omit it to skip startup imports.

## Dashboard settings

| Where | What to change |
| --- | --- |
| Settings > General | Interface language, cached first-chapter covers, incomplete or stalled source detection and automatic migration for exact matches. |
| Settings > Downloads | Storage folder, one CBZ or image folder per chapter, `Source/Series` (HakuNeko) or `Series` layout, parallel sources, chapters per source and per-domain request delay. |
| Settings > Languages | Preferred content languages for imports and multilingual sources. |
| Settings > Network | Test and save an outbound proxy: SOCKS5/SOCKS5h, HTTP or HTTPS CONNECT, or a gost HTTP/2 tunnel (`http2://`). The browser fallback uses a local relay for SOCKS5 and gost HTTP/2. |
| Settings > Data & storage | Disk usage, cleanup and finished-job retention (`0` days keeps all history). |
| Settings > Sources | Adult-source visibility and connector updates. |
| Tasks | Scheduled checks (default `0 */6 * * *`), automatic downloads, Discord or ntfy notifications and maintenance. |

Tanko prefers native connectors when both implementations cover a site. Health checks and the broken-source filter help narrow searches, but sites can change or block requests. Keep throttling enabled and avoid frequent checks.

## Single sign-on

The wizard's **Access** step shows whether OIDC is active. **Show OIDC setup instructions** helps you prepare environment variables and a callback URL. It does not activate SSO. OIDC is managed by the **server environment**. Both `OIDC_ISSUER` and `OIDC_CLIENT_ID` are required to enable it. If either is missing, Tanko does not require OIDC sign-in.

1. Register an authorization-code client with your provider. For a public URL of `https://tanko.example.org`, register `https://tanko.example.org/auth/callback` as the redirect URI.
2. Set `OIDC_PUBLIC_URL` to the external origin, `OIDC_ISSUER` to the provider's issuer URL and `OIDC_CLIENT_ID` to the registered ID. For a confidential client, inject `OIDC_CLIENT_SECRET` through the deployment environment. Never commit secrets.
3. If using a reverse proxy, forward the public host and WebSocket upgrades. Recreate the service after environment changes. Verify sign-in in a private window before allowing remote access.

| Optional variable | Behavior |
| --- | --- |
| `OIDC_SCOPES` | Defaults to `openid profile email`. Request any extra scope your provider needs for groups. |
| `OIDC_ALLOWED_GROUPS` | Comma-separated names. If set, the `groups` array must contain at least one match. Otherwise no group filter applies. |
| `OIDC_SESSION_TTL_HOURS` | Defaults to `168` hours; minimum session lifetime is five minutes. |
| `OIDC_SESSION_SECRET` | Signing secret. If omitted, Tanko generates one and persists it in SQLite. |

## Deployment variables

Set these under `services.tanko.environment` in the local Compose file or in the server process environment.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST`, `PORT` | `0.0.0.0`, `8080` | Server bind address and port, separate from the published host port. |
| `PUBLIC_URL`, `ALLOWED_HOSTS` | Unset | Allow the public URL's hostname and any comma-separated extra hostnames alongside loopback names. `OIDC_PUBLIC_URL` takes precedence over `PUBLIC_URL`. This is not authentication. |
| `DATA_DIR` | `/data` in Docker, otherwise `./data` | Persistent server state. `HAKUNEKO_DATA` is a legacy fallback. |
| `IMPORT_PATH` | Unset | Library path to scan at startup. |
| `IMPORT_AUTO_CONFIRM` | `auto` | Confirm reliable matches, `all` for every match or `none` for manual review. |
| `IMPORT_AUTO_DOWNLOAD` | `0` | `1` enables future automatic downloads for imported series. |
| `CONNECTORS_AUTO_RESTART` | `1` | Set to `0` to disable restart after a connector update changes files. |
| `CONNECTORS_COMMIT` | Built-in pin | Override the upstream connector revision. |
| `SOURCES_PACK_URL`, `SOURCES_PACK_SHA256` | Built-in URL, no digest | Use a commit-pinned pack URL or supply the expected SHA-256 digest. Unverified updates are refused. |
| `TANKO_IMAGE_CACHE_BYTES`, `TANKO_PAGE_CACHE_BYTES` | `134217728`, `67108864` | Image and chapter-page cache budgets in bytes. |
