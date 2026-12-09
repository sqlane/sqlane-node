# Releasing

1. Each pull request that changes what the package publishes (`src/` without the tests, `types/`, `package.json`
   without `devDependencies` and `scripts`, `README.md`, `LICENSE`) adds a changeset: `pnpm changeset`. Its text is
   the release note.
2. A merge to `main` creates or updates the pull request `chore(release): version packages`.
3. To release: review and merge that pull request.
4. Run the `Release` workflow: `gh workflow run release.yml --ref main` (or Actions → Release → Run workflow).
5. Approve the `npm` deployment in the run. npm shows the version a few minutes later.
6. After a new major: in a pull request, set `test/package_smoke/package.json` to the new major (`^N.0.0`) and run
   `npm install` in that folder. Until it merges, the Package smoke test fails on every pull request: it requires the
   lockfile to hold the latest major on npm.

A merge to `main` requires the CI checks: Checks, Changeset, Package smoke test, Conventional Commits and the tests on each
Node.js version. GitHub runs no workflow on a pull request that the default `GITHUB_TOKEN` opens, so the release
workflow opens it with the token of a GitHub App:

- The app has the repository permissions Contents and Pull requests (read and write), and is installed on this
  repository only.
- The repository variable `RELEASE_APP_CLIENT_ID` holds its client ID, and the secret `RELEASE_APP_PRIVATE_KEY` a
  private key of it.

Pre-releases: `pnpm changeset pre enter next` (versions `x.y.z-next.N`, npm tag `next`), `pnpm changeset pre exit`.

Test a build in an app without publishing: `pnpm pack` at the root, then `pnpm add /path/to/sqlane-core-<version>.tgz`.
Or the preview of a pull request on pkg.pr.new (its comment has the install command).

## The website

The release workflow deploys [node.sqlane.com](https://node.sqlane.com) after each publish
(`.github/workflows/docs.yml`; "Run workflow" there deploys again). Each major in `docs/versions.json` is built from its
newest release tag, at `/v<major>/`, and the version switcher lists those majors; a path without a listed major goes to
the newest one. To publish the docs of a new major, or to stop publishing an old one, edit the list. A docs fix reaches
the website with the next release.

GitHub Pages: Settings → Pages, source "GitHub Actions" and custom domain `node.sqlane.com`, with HTTPS enforced. The
organization verified `sqlane.com`, which covers its subdomains. DNS: `node.sqlane.com` is a `CNAME` to
`sqlane.github.io`.
