# Tanko
> ⚠️ **Work in progress**: Tanko is under active development and not yet
> stable. Features may change or break without notice.

Tanko is a headless manga and manhwa downloader and tracker with a web
dashboard. It is based on the engine of
[HakuNeko](https://github.com/manga-download/hakuneko), whose source
connectors it reuses, kept up to date automatically. Tanko also ships
its own native connectors for good sources HakuNeko lacks, and they win
when both provide the same site. It works like a
Sonarr for manga: follow series, detect new chapters, download them
automatically, and get notified. Sources are managed for you: the list
syncs automatically, unhealthy sources are filtered out, and downloads
fail over to a working one, so your chapters stay up to date without
you ever managing source outages.

| | |
|---|---|
| ![Library view with followed series and covers](docs/screenshots/library.png) | ![Discover view for searching sources](docs/screenshots/discover.png) |
 | ![Tasks view with scheduled checks, maintenance tools and better-source scan](docs/screenshots/tasks.png) | |

## Features

- Source catalog synced from HakuNeko and extended with our own connectors, with health checks
- Sonarr-like library: follow series, auto-download new chapters
- Persistent download queue with retries and rate limiting
- CBZ or image folder output, HakuNeko-compatible layout, fully
  compatible with readers such as [Komga](https://github.com/gotson/komga)
- Dark web dashboard (English/French) with live updates
- Optional first-chapter thumbnails cached locally
- Cron scheduler with Discord/ntfy notifications
- Optional outbound proxy for every request: SOCKS5 (with auth), HTTP/HTTPS
  CONNECT or a gost HTTP/2 tunnel, with a built-in connectivity test. The
  anti-bot browser exits through it too (SOCKS5 and gost h2 via the built-in
  loopback relay)
- Existing library import and source failover

## Requirements

Measured on the shipped Docker image:

- **RAM**: ~100 MB at idle. The embedded Chromium (anti-bot fallback) adds
  ~800 MB while a protected source is in use and until 5 minutes after its
  solved session expires (30 minutes), then exits on its own. 1 GB works;
  2 GB is comfortable.
- **Disk**: ~1.4 GB image + your library.
- **Docker or Podman**; or Node.js >= 22 to run outside a container (Chromium
  is optional there - only used if a system binary is present).


## Quickstart (Docker)

```bash
cp docker-compose.yml.example docker-compose.yml
docker compose up -d --build
```

The dashboard is at http://localhost:8080. All data (SQLite database,
settings, downloaded library) lives in `./data`, mounted as `/data` in the
container.

Podman works too: the image is OCI-compatible, `podman build -t tanko .` or
`podman-compose up -d` with the same compose file.

### Production deployment (GitOps)

`compose.yaml` is the production stack: the image is **pinned by git tag** and the
`gitops:bump` job rewrites that line on every tag, then fires the Arcane webhook
(`ARCANE_WEBHOOK_TANKO`). The Arcane agent on the host runs a *Git Sync Pull* on
`main` (Auto Sync every 15 min, Pull Image After Sync, Redeploy After Sync). Rollback
= `git revert` of the bump commit.

The sync replaces the project directory on every run, so nothing untracked lives
there: data (`/data`), the library (`/biblio`), the published port and the OIDC
secret come from the sync's environment variables (`TANKO_DATA_DIR`,
`TANKO_BIBLIO_DIR`, `TANKO_PORT`, `OIDC_CLIENT_SECRET`, `OIDC_PUBLIC_URL`). WUD only
watches the Arcane containers themselves; the app carries `wud.watch: "false"`.

Building from GitHub without cloning:

```bash
docker build -t tanko:latest github.com/nils010485/tanko#latest   # stable release
docker build -t tanko:nightly github.com/nils010485/tanko         # latest main
```

## Configuration

Chapter format, download parallelism (parallel sources × chapters per
source), throttle and preferred languages are user settings: change them
anytime in the dashboard's Settings tab, they are persisted in the
database.

Environment variables, set in `docker-compose.yml` (deployment only):

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | HTTP port of the service |
| `CONNECTORS_AUTO_RESTART` | `1` | restart after a source sync to load new connectors; `0` disables |
| `IMPORT_PATH` | (empty) | container path of an existing library to import at startup |
| `IMPORT_AUTO_CONFIRM` | `auto` | `auto` confirms reliable matches, `all` confirms everything, `none` requires manual validation |
| `IMPORT_AUTO_DOWNLOAD` | `0` | `1` makes imported series auto-download future chapters |
## Development

Requires Node.js >= 22.

```bash
npm install
npm run build
DATA_DIR=./data node packages/server/dist/index.js
```

With hot reload:

```bash
npm run dev
```

Tests:

```bash
npm test
```

### Git hooks

A versioned `pre-push` hook runs lint + tests before every push. Activate
it once per clone:

```bash
git config core.hooksPath .githooks
```

## Monorepo layout

```
packages/
├── shared/     # shared DTO types (REST + WebSocket)
├── core/       # headless engine + connectors
│   └── vendor/ # HakuNeko connectors, synced automatically
├── server/     # Fastify + SQLite (node:sqlite), download queue, scheduler
└── dashboard/  # Vite + React + Tailwind, dark theme, EN/FR
```

## Notes

- The legacy connectors come from the HakuNeko repository. Some sites have
  changed or block scraping. The health check and the working-sources filter
  help sort it out. Key sites can be added as native connectors in
  `packages/core/src/sources/native/`.
- Respect the source sites: throttling is enabled by default, avoid overly
  frequent checks.

## License

MIT, see [LICENSE](LICENSE). The HakuNeko connectors in
`packages/core/vendor/` are public domain (Unlicense), see the upstream
repository for details.
