# Web app hosting on Vercel

Status: Accepted
Date: 2026-09-23

## Context

The tester MVP needs the Expo web export hosted at `app.medusapos.com`. The
repo's first deploy path was a GitHub Actions workflow calling the Vercel CLI,
which needs a `VERCEL_TOKEN` Actions secret. A Vercel token cannot be minted
from the CLI, and a long-lived token in Actions is one more secret to rotate.

## Decision

- **Team:** the Vercel project `medusapos` lives on the **WCPOS** team
  (`wcpos`, Pro plan), not Paul's personal Hobby team. MedusaPOS is a
  commercial product and Hobby is for non-commercial use.
  Org ID `team_yEMrtaJstckKmEA3FnMnNYCF`, project ID
  `prj_dV8tlEh5AP2Nc0CsZp2F42op3qwX`.
- **Deploy method:** Vercel's GitHub integration. Every push to `main`
  deploys to production; other branches and PRs get preview deployments.
  No Actions secret is involved, and `.github/workflows/deploy.yml` is
  removed so a token can never cause a second, competing deploy.
- **Build definition lives in the repo:** `apps/expo/vercel.json` names the
  install and build commands and the `dist` output. `scripts/vercel-install.sh`
  fetches TallyUI at the pinned commit into the sibling `tallyui` directory
  that the root `pnpm.overrides` expect, then runs
  `pnpm install --frozen-lockfile`. The build runs `expo export` and then
  `scripts/check-web-bundle.sh`, so a leaked secret fails the deployment.
  `expo export` can give two builds one script name with different content,
  which the year-long cache header below does not allow, so right after it
  `apps/expo/scripts/export-web.mjs` names every script after its final
  content, and the bundle check fails when a name and its content differ.
- **Node.js version:** `engines.node` in `apps/expo/package.json` (22.x).
  Vercel reads it from the project's root directory and every CI job reads it
  through `setup-node`'s `node-version-file`.
- **Project settings outside the repo:** only the Root Directory
  (`apps/expo`). Everything else comes from the repo.
- **Domain:** `https://app.medusapos.com`, live since 2026-09-23. The
  Squarespace DNS for `medusapos.com` has a CNAME `app` to
  `fc1c92f7c405b05b.vercel-dns-016.com` and a `_vercel` TXT record proving
  ownership to the WCPOS team. Squarespace has no DNS API; records are edited
  in its web dashboard.

## Consequences

- `TALLYUI_REF` lives only in `.github/workflows/ci.yml`;
  `scripts/vercel-install.sh` reads it from there, so one edit bumps both.
- **What a path answers** is one ordered `routes` list in `vercel.json`
  (Vercel allows no `rewrites`, `redirects` or `headers` beside it). A code
  file that does not exist answers 404 with `Cache-Control: no-store`, never
  the app's HTML: screens load as their own files, and a till that asks for
  one during a deployment must be able to ask again. The year-long cache
  header of `/_expo/static/` sits after `handle: hit`, so only a file that
  was found carries it; as a plain header rule it also marked the 404.
  `apps/expo/tests/web-routes.test.ts` holds the list to this, and
  `e2e/serve.mjs` answers a missing code file the same way.
- `vercel.json` does not use `cleanUrls`: with it, Vercel redirects
  `/index.html` to `/` and the SPA fallback rewrite returns 404 on reload.
- Preview deployments sit behind Vercel's deployment protection; testers use
  `https://app.medusapos.com`.
- The app is served from a public HTTPS origin, so a browser signing in to a
  backend on `localhost` goes through Chrome's Local Network Access check:
  the tester must allow the "access devices on your local network" prompt.
- Changing the Root Directory is a Vercel dashboard change, not a PR.
