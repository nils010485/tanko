import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

describe('infra configuration hardening', () => {
    it('pins compose.yaml to the release image and requires the OIDC secret', () => {
        const compose = read('compose.yaml');
        expect(compose).toMatch(/^ +image: registry\.begou\.dev\/root\/tanko:v\d+\.\d+\.\d+$/m);
        expect(compose).toContain('init-permissions:\n        condition: service_completed_successfully');
        expect(compose).toContain(`OIDC_CLIENT_SECRET: \${OIDC_CLIENT_SECRET:?OIDC_CLIENT_SECRET is required}`);
        for (const dead of ['CHAPTER_FORMAT', 'DOWNLOAD_CONCURRENCY', 'DOWNLOAD_THROTTLE_MS', 'PREFERRED_LANGUAGES']) {
            expect(compose).not.toContain(dead);
        }
    });

    it('gates CI image/deploy jobs on check and restricts release tags', () => {
        const ci = read('.gitlab-ci.yml');
        expect(ci).toContain('needs: ["check"]');
        expect(ci).toContain('needs: ["image:oci", "check"]');
        expect(ci.match(/if: \$CI_COMMIT_TAG =~ \/\^v\\d\+\\\.\\d\+\\\.\\d\+\$\//g)).toHaveLength(2);
        expect(ci).toContain('npm audit --omit=dev --audit-level=high');
        expect(ci).not.toContain(`oauth2:\${GITOPS_PUSH_TOKEN}@`);
        expect(ci).toContain(`AUTH=$(printf "oauth2:%s" "$GITOPS_PUSH_TOKEN" | base64 | tr -d "\\n")`);
        expect(ci).toContain('git -c "http.extraHeader=Authorization: Basic $AUTH" clone');
        expect(ci).toContain('git -c "http.extraHeader=Authorization: Basic $AUTH" push');
        expect(ci).toContain('git diff --quiet && git diff --cached --quiet || git commit');
        expect(ci).toContain(`curl -fsS -X POST "https://arcane.angel/api/webhooks/trigger/\${ARCANE_WEBHOOK_TANKO}"`);
    });

    it('runs the runtime image as node without APP_VERSION env', () => {
        const dockerfile = read('Dockerfile');
        expect(dockerfile).toContain('RUN mkdir -p /data && chown -R node:node /app /data');
        expect(dockerfile).toContain('USER node');
        expect(dockerfile).toContain('ENV TANKO_BROWSER_NO_SANDBOX=1');
        expect(dockerfile).not.toContain('ENV APP_VERSION');
        expect(dockerfile.match(/for f in package\.json packages\/shared/g)).toHaveLength(1);
        expect(dockerfile).toContain('fs.writeFileSync(f,JSON.stringify(j,null,2)+"\\n")\' packages/server/package.json');
    });

    it('ignores non-runtime paths in docker context', () => {
        const ignore = read('.dockerignore').split('\n');
        for (const entry of ['docs', 'scripts', '.plasma', '.env*', 'docker-compose.yml']) {
            expect(ignore).toContain(entry);
        }
    });

    it('typechecks in the pre-push hook after build', () => {
        const hook = read('.githooks/pre-push');
        expect(hook.indexOf('npm run build')).toBeLessThan(hook.indexOf('npm run typecheck'));
        expect(hook.indexOf('npm run typecheck')).toBeLessThan(hook.indexOf('npm test'));
    });

    it('reads KEEP_LANG from the environment and documents the tanko backup', () => {
        const script = read('scripts/purge-languages.cjs');
        expect(script).toContain("const KEEP_LANG = process.env.KEEP_LANG ?? 'en';");
        expect(script).toContain('cp data/tanko.db data/tanko.db.bak');
    });

    it('pins toolchain deps, audit overrides and Node engines', () => {
        const pkg = JSON.parse(read('package.json'));
        expect(pkg.engines.node).toBe('>=22.13');
        expect(pkg.devDependencies['@biomejs/biome']).toBe('2.5.15');
        expect(pkg.devDependencies['puppeteer-core']).toBe('^25.17.0');
        expect(pkg.devDependencies.ws).toBe('^8.23.0');
        expect(pkg.overrides['css-what']).toBe('^8.1.0');
        expect(pkg.overrides.minimatch).toBe('^11.0.10');
        expect(pkg.overrides.zod).toBe('^4.6.6');
        expect(pkg.overrides['rebrowser-puppeteer-core']).toBe('^25.16.0');
    });

    it('aligns the biome schema with the CLI and drops noImplicitAny override', () => {
        const biome = JSON.parse(read('biome.json'));
        expect(biome.$schema).toContain('/schemas/2.5.15/schema.json');
        const tsconfig = JSON.parse(read('tsconfig.base.json'));
        expect(tsconfig.compilerOptions).not.toHaveProperty('noImplicitAny');
    });
});
