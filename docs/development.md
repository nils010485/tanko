# Deployment and development

See [Run with Docker](../README.md#run-with-docker) and [Setup and settings](setup.md) for a local installation.

## Sizing and containers

Earlier Docker measurements put idle RAM at about 100 MB and the image at about 1.4 GB, excluding the library. Allow roughly 800 MB extra for Chromium when a source needs the browser fallback. Plan for 1–2 GB of RAM, preferably 2 GB. Usage varies with sources and concurrency. Browser sessions last up to 30 minutes before renewal; Chromium can shut down after five idle minutes with no retained session.

The image also works with Podman. Use `podman build -t tanko .` or `podman-compose -f docker-compose.yml up -d --build` after preparing the local file.

To build directly from GitHub without cloning, use the versioned tag once it is published there. The `main` branch can lag the release, and `latest` is not a reliable release pin.

```sh
docker build -t tanko:v0.10.0 'https://github.com/nils010485/tanko.git#v0.10.0'
docker build -t tanko:main 'https://github.com/nils010485/tanko.git#main'
```

## Production GitOps

[compose.yaml](../compose.yaml) is the project-specific production stack, not the local example. The [GitLab pipeline](../.gitlab-ci.yml) pins the image to a release tag in `gitops:bump` and triggers `ARCANE_WEBHOOK_TANKO`. Arcane pulls `main` with Git Sync, pulls the image and redeploys. The deployment uses a 15-minute auto-sync interval as a fallback. To roll back the image pin, revert the bump commit.

Sync replaces the project directory. Keep persistent files outside it and inject `TANKO_DATA_DIR` (`/data`), `TANKO_BIBLIO_DIR` (`/biblio`), `TANKO_PORT`, `OIDC_CLIENT_SECRET` and `OIDC_PUBLIC_URL` through the sync environment. Review the deployment-specific issuer, client ID and groups before reuse. This stack imports `/biblio` at startup and requires the OIDC client secret.

## Local development

Use Node.js 22.13 or newer. A system Chromium installation is optional for browser-backed sources. From the repository root:

```sh
npm ci
npm run build
DATA_DIR=./data npm start
```

`npm run dev` watches the server. For dashboard hot reload, run `npm run dev -w @tanko/dashboard` in another terminal. After building, run `npm run lint`, `npm run typecheck` and `npm test`. Enable the versioned [pre-push hook](../.githooks/pre-push) once per clone with `git config core.hooksPath .githooks` to run lint, build, type checks and tests before pushing.

## Workspace map

- [shared](../packages/shared/) — REST and WebSocket types, title normalization and ranking.
- [core](../packages/core/) — headless engine, [native sources](../packages/core/src/sources/native/) and [vendored HakuNeko code](../packages/core/vendor/).
- [server](../packages/server/) — Fastify, SQLite (`node:sqlite`), download queue and scheduler.
- [dashboard](../packages/dashboard/) — Vite, React and Tailwind, with English and French translations.

Tanko uses the [MIT license](../LICENSE). The vendored HakuNeko connectors come from the [upstream project](https://github.com/manga-download/hakuneko) under the Unlicense.
