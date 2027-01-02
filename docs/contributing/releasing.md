# Releasing

1. Each pull request that changes what the package publishes (`src/` without the tests, `types/`, `package.json`
   without `devDependencies` and `scripts`, `README.md`, `LICENSE`) adds a changeset: `pnpm changeset`. Its text is
   the release note.
2. A merge to `main` creates or updates the pull request `chore(release): version packages`.
3. To release: review and merge that pull request.
4. Run the `Release` workflow: `gh workflow run release.yml --ref main` (or Actions → Release → Run workflow).
5. Approve the `npm` deployment in the run. npm shows the version a few minutes later.
6. After a new major: in a pull request, set `test/package_smoke/package.json` to the new major (`^N.0.0`) and run
   `npm install` in that folder. Until it merges, the smoke tests fail on every pull request: they require the lockfile
   to hold the latest major on npm.

A merge to `main` requires the CI checks: Checks, Changeset, Conventional Commits and Tests passed. The last one stands
for all jobs of `.github/workflows/tests.yml`: the integration tests of each database on Node.js 24, and a smoke test on
Node.js 22, 24 and 26. The `Release` workflow runs the same jobs before it publishes. GitHub runs no workflow on a pull request that the default `GITHUB_TOKEN` opens, so the release
workflow opens it with the token of a GitHub App:

- The app has the repository permissions Contents and Pull requests (read and write), and is installed on this
  repository only.
- The repository variable `RELEASE_APP_CLIENT_ID` holds its client ID, and the secret `RELEASE_APP_PRIVATE_KEY` a
  private key of it.

Pre-releases: `pnpm changeset pre enter next` (versions `x.y.z-next.N`, npm tag `next`), `pnpm changeset pre exit`.

Test a build in an app without publishing: `pnpm pack` at the root, then `pnpm add /path/to/sqlane-core-<version>.tgz`.
Or the preview of a pull request on pkg.pr.new (its comment has the install command).

## Migration guides

A breaking change adds to the guide of its major, `docs/migrations/<major>.md`, in the parts of
[the 12.0 guide](../migrations/12.md):

- **Who must act**, **Upgrade** and **What may break**, short. Upgrade says whether the deploy can roll.
- **One H2 per area**, with the old and the new code. A summary of the renames is a code block of language `diff`, not a
  table of two columns: a phone clips the second column.
- **Silent changes**, the changes that give no error in JavaScript: one H3 each, with **What changed**, **What you
  see** and **Grep**, then all the greps as commands.
- **Rollback.**
- **Docs touched.** A breaking change edits at most three places: its entry in `docs/api.md`, the Learn section that
  explains it, and the guide. The guide links the other two.
- **Prisma users.** A version that adds a table says so: Prisma users add it to the external tables of
  `prisma.config.ts` (see [Prisma](../adapters.md#prisma)).

A new guide gets a row in [Upgrading](../upgrading.md) and a link in [docs/README.md](../README.md). The guides are not
pages of the website: they read on GitHub, from the Upgrading page.

## The website

The release workflow deploys [sqlane.com](https://sqlane.com) after each publish
(`.github/workflows/docs.yml`; "Run workflow" there deploys again). Each major in `docs/versions.json` is built from its
newest release tag, and the version switcher lists those majors. The newest is at the root (`/api`), at URLs that stay
when the next major comes out; an older one is at `/v<major>/`. A path of the newest or an unlisted major
(`/v12/api`, `/v9/api`) goes to the root. To publish the docs of a new major, or to stop publishing an old one, edit the list. A docs fix reaches
the website with the next release, or before it, without a changeset: "Run workflow" on `main` with source `main`
builds the newest major from `main` (`node scripts/build_site.js --newest-from-head`). The site then describes `main`,
which may hold changes that are not on npm yet.

GitHub Pages: Settings → Pages, source "GitHub Actions" and custom domain `sqlane.com`, with HTTPS enforced. The
organization verified `sqlane.com`. DNS, in Route 53: `sqlane.com` has the `A` and `AAAA` records of GitHub Pages, and
`www.sqlane.com` is a `CNAME` to `sqlane.github.io`, which Pages sends to `sqlane.com`.

The website was at `node.sqlane.com` until 12.3.2. Nothing serves that domain now, so the links in the READMEs on npm
and the `docsUrl` of the errors of those versions no longer work.
