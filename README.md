# <img src="packages/dashboard/public/kitsune.svg" width="44" alt=""> Tanko

Follow manga and manhwa on your own server. Tanko checks for new chapters and saves them as CBZ files or image folders for readers like [Komga](https://github.com/gotson/komga).

> Tanko is in active development. Settings and features may change.

![Library showing followed series and chapter progress](docs/screenshots/library.png)

## Run with Docker

From the repository root, copy the example:

```sh
cp docker-compose.yml.example docker-compose.yml
```

In `docker-compose.yml`, remove the `/path/to/your/library:/biblio` line or replace `/path/to/your/library` with an absolute host path. Keep `/biblio` as the path inside Tanko. Make `./data` and any library mount writable by the container's `node` user.

Select the local file explicitly to avoid loading the production `compose.yaml`:

```sh
docker compose -f docker-compose.yml up -d --build
```

Open <http://localhost:8080>. By default, `./data` holds your settings and library. Keep access private unless you [configure authentication](docs/setup.md#single-sign-on).

**First run:** The wizard walks you through languages, access, sources, storage and scheduled checks. Review your choices before saving. Reopen it from **Settings > General > Run setup again**.

| Discover | Tasks |
| --- | --- |
| ![Search for a series by title](docs/screenshots/discover.png) | ![Schedule checks and run maintenance](docs/screenshots/tasks.png) |

## Sources

Tanko combines [HakuNeko](https://github.com/manga-download/hakuneko) connectors with its own. If a source fails, Tanko can try another one.

[Setup and settings](docs/setup.md) · [Deployment and development](docs/development.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
