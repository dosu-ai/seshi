# Releasing seshi

Releases run as a weekly train: every Wednesday at 16:00 UTC, the `ci` workflow runs its gates
on `main` and cuts a release if there is a release-triggering commit (`feat`, `fix`, `perf`, or a
breaking change) since the last `vX.Y.Z` tag (`release.config.js`, `.github/workflows/ci.yml`).
Other Conventional Commits (`docs`, `chore`, `ci`, …) ride along in the next one. Merges to `main` in between are tested but
not released, so a week's changes, and any upgrade steps they need, ship together as one
version.

To release between trains (a fix that can't wait, or a second release in a week), run the
workflow by hand on `main` with `release` set:

```sh
gh workflow run ci.yml --ref main -f release=true
```

or open **Actions → ci → Run workflow**, pick `main` and tick `release`. It runs the same gates
and the same jobs as the train. A run that finds no release-triggering commit since the last tag
releases nothing. If `main` moves while a run's gates are going, semantic-release will not
release the older commit, and the `release` job fails saying so: run it again by hand. Nothing is released from any other branch, and nothing is published by hand
outside this workflow.

## What a release does

1. **Gates.** The `test`, `test-windows`, `python-client`, `docker`, `binaries` and
   `darwin-cross-check` jobs pass. `binaries` builds `seshi` natively
   on a runner for each of the six targets and runs `scripts/release/smoke.ts` on it: serve on a
   folder store, `admin init`, `login --key` (the smoke test sets `SESHI_KEYCHAIN=true` to
   store the org key through `Bun.secrets` in the macOS Keychain or Windows Credential Manager,
   required there; the 0600 file is accepted on Linux runners, which have no secret service),
   `whoami`, an `upload` that the uploader must
   redact with an RE2 rule pack the server serves, `capture install` into a temporary home (every
   hook must name the binary's own path), `logout`. It also times a real `seshi hook` with that
   binary (`check:hook --binary`, 250 ms). It then installs the build
   with `install.sh`, or `install.ps1` under PowerShell 7 and Windows PowerShell 5.1, from a local
   copy of the release. `darwin-cross` builds the two macOS targets on Linux, as the release
   job does, and `darwin-cross-check` runs `codesign --verify` on them on a Mac. Bun's signer
   for macOS binaries has broken before, and its x64 build keeps Bun's own signature, which no
   longer matches, so `scripts/release/build.ts` gives both darwin binaries a fresh ad-hoc
   signature (`scripts/release/macho-sign.ts`, no `codesign` needed) before archiving them.
2. **`release`** runs semantic-release. It picks the version from the commits, writes it into
   `packages/ts/model/package.json`, `bun.lock`, the Python client's
   `packages/py/client/src/seshi/_version.py`, the image tag the Docker kit pins in
   `deploy/compose/compose.yaml`, the release the Claude Code plugin installs in a cloud
   session (`integrations/claude-code/plugin/hooks/capture.sh`), and the seshi release the
   Docker Sandboxes kit installs (`deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.yaml`)
   (`scripts/release-version.ts`), cross-compiles every target with `scripts/release/build.ts`
   into `dist/release/`, writes the two Linux archive SHA-256 digests into
   `deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.dockerfile`
   (`scripts/release/sandbox-digests.ts`), commits the version and digest pins, pushes the tag,
   and publishes the GitHub release with these assets:

   | Asset | |
   |---|---|
   | `seshi-<os>-<cpu>.tar.gz` | macOS and Linux: `seshi` and `LICENSE` |
   | `seshi-windows-<cpu>.zip` | Windows: `seshi.exe` and `LICENSE` |
   | `seshi-server-linux-<cpu>.tar.gz` | The server build for Linux (x64, arm64): the same `seshi` with the LanceDB search backend (F10.6), what the image ships. Not on npm, and not what the install scripts fetch |
   | `seshi-server-sql-linux-<cpu>.tar.gz` | The `-sql` server build for Linux: the server build with DuckDB, for `sql` on a LanceDB index, with DuckDB's library and its `lance` extension in `duckdb/` beside the binary, what the `-sql` image ships. The extension comes from extensions.duckdb.org, checked against `scripts/duckdb-extensions.json`; bumping `@duckdb/node-api` needs new pins there, and the build refuses a DuckDB version it has none for |
   | `install.sh`, `install.ps1` | The install scripts (stable at `…/releases/latest/download/`) |
   | `SHA256SUMS` | `sha256sum` format, over every asset above |

3. **`npm`** downloads that release's archives, checks them against `SHA256SUMS`, builds the npm
   packages from them (`scripts/release/npm.ts`) and publishes them with provenance
   (`scripts/release/publish-npm.ts`), in this order: `@dosu/seshi-<target>` for each target,
   `@dosu/seshi-model`, `@dosu/seshi-client`, then the `@dosu/seshi` launcher. Before the
   launcher it waits until every npm install can see the platform packages (see
   [npm and its CDN](#npm-and-its-cdn)), so `npm i @dosu/seshi` never resolves a platform
   package that is not there yet. A version the registry already lists is skipped, so the job
   can be re-run. Prereleases go under the `next` tag.
4. **`image`** downloads the two Linux server archives, checks them, and builds
   `ghcr.io/<repo>` for linux/amd64 and linux/arm64 from those binaries
   (`--build-arg BINARY=prebuilt`), tagged `X.Y.Z`, `X.Y` and `latest`, with OCI index
   annotations, an SPDX SBOM, max-level BuildKit provenance, and a Sigstore-signed GitHub
   Artifact Attestation (`actions/attest-build-provenance`, verifiable with
   `gh attestation verify oci://ghcr.io/dosu-ai/seshi:X.Y.Z --owner dosu-ai`). From the two
   `seshi-server-sql-linux-*` archives it builds and attests the `-sql` image the same way
   (`--build-arg VARIANT=sql`), tagged `X.Y.Z-sql`, `X.Y-sql` and `latest-sql`. Then
   **`verify-kit`** checks out the tag and runs `scripts/docker-kit-smoke.sh`: it pulls the
   default image without a login, as a user would, and boots the Docker kit in each variant
   against it. Until `image` finishes, the kit at the new tag names an image that does not
   exist yet (the release commit carries the new pin). If `image` fails, re-run the workflow's
   failed jobs once the cause is fixed: `image` builds the same tag again, and `verify-kit`
   follows it.
5. **`sandbox-kit`** runs in parallel with `image` (`needs: release`). It builds the Docker
   Sandboxes kit at the tag, downloading this release's Linux binaries and checking them against
   both the committed SHA-256 digests in `seshi-sandbox-kit.dockerfile` and `SHA256SUMS`, and
   pushes `ghcr.io/<repo>-sandbox-kit` for linux/amd64 and linux/arm64, tagged `X.Y.Z`, `X.Y`
   and `latest`. **`verify-sandbox-kit`** then runs `scripts/sandbox-kit-smoke.sh` at the tag
   against both published images, pulled without a login. If `sandbox-kit` fails, fix the cause
   and re-run the workflow's failed jobs (`sandbox-kit` rebuilds the same tag and
   `verify-sandbox-kit` follows it). GHCR makes a new package private: the first time
   `sandbox-kit` publishes, make `seshi-sandbox-kit` public in the organization's package
   settings, then re-run `verify-sandbox-kit`.
6. **`pypi`** builds the Python client from the release's tag and publishes it to PyPI as
   `seshi` ([below](#pypi)).
7. **`verify`** installs the published release on all six platforms with `install.sh` or
   `install.ps1` from GitHub, smoke tests it, then `npm i -g @dosu/seshi@X.Y.Z` and
   `npx @dosu/seshi@X.Y.Z --version`, once each. It starts after **`npm-served`**, one Linux job
   that waits until every npm install can see X.Y.Z of the launcher and every platform package
   (`scripts/release/wait-npm.ts`, [npm and its CDN](#npm-and-its-cdn)), so an install
   without the binary is a broken release, not a slow registry.
8. **`helm`** calls `.github/workflows/helm.yml` at tag `vX.Y.Z` after `image` finishes:
   `scripts/release-version.ts` bumped `deploy/helm/seshi/Chart.yaml`'s `appVersion` to `X.Y.Z`
   (and its chart `version`), and the workflow runs `check` and the `kind` e2e matrix against the
   published image before pushing the new chart version to `oci://ghcr.io/dosu-ai/charts/seshi`.

## npm and its CDN

`npm publish` returns before the registry lists the new version. The registry's CDN keeps each
package document for its `max-age` (300 seconds) and does not purge it on publish, so a copy
fetched before the version was listed, by anyone, can be served for up to 300 seconds after.
npm skips an optional dependency it cannot find, so a launcher installed from such a copy has
no binary, and `--prefer-online` does not help: it only revalidates npm's own cache.

`scripts/release/wait-npm.ts` therefore reads the registry origin, which the CDN does not cache
(`https://registry.npmjs.org/<name>?write=true`), until it lists the version of every package,
then waits out the `max-age` the origin's `Cache-Control` gives, plus 30 seconds. After that no
CDN node can hold a copy from before. Reading the CDN instead would cache the old document on
the nodes it reaches, and one node listing the version says nothing about the others. The wait
adds about five and a half minutes to `npm` (before the launcher) and to `npm-served` (before
`verify`).

## Targets

The release job installs with `bun install --cpu='*'`, so both Linux server builds find
LanceDB's native package for their CPU (`scripts/build-binary.ts` refuses a server build whose
package is missing, rather than ship one without it).

`scripts/release/targets.ts` is the one list: darwin-arm64, darwin-x64, linux-x64, linux-arm64
(glibc), windows-x64 and windows-arm64. x64 builds use Bun's `-baseline` target. The install
scripts and the npm launcher map machines onto the same ids, and `scripts/install/install.test.ts`
keeps the install scripts in step. Adding a
target (musl, say) means a line there, a runner in the `binaries` and `verify` matrices, and
the install script's detection.

## The workflow's own security

`ci.yml` gives every job a read-only `GITHUB_TOKEN`; `release`, `image` (`packages: write`,
`id-token: write` and `attestations: write`, for signed build provenance), `sandbox-kit`
(`packages: write`), `npm` (`id-token: write`, for provenance) and `pypi` (`id-token: write`,
for PyPI's trusted publishing, in the `pypi` environment) grant themselves more. No checkout
keeps its credentials: semantic-release pushes the release commit and tag with the abbs-bot
app token it is handed. Every action is pinned to a commit SHA with its release in a trailing
comment (`uses: owner/action@<sha> # vX.Y.Z`), as are the Dockerfile's base images, the S3
test service image (by digest) and awscli. Dependabot (`.github/dependabot.yml`) proposes
action and Docker base-image updates weekly. To bump an action by hand, resolve the tag with
`gh api repos/<owner>/<repo>/git/ref/tags/<tag>` (an annotated tag's object is a tag: follow
it through `git/tags/<sha>` to the commit) and update the comment with the SHA. To bump a base
image in `apps/seshi/Dockerfile` by hand, resolve the tag's multi-arch index digest from the
registry with `docker buildx imagetools inspect <image>:<tag>` and replace its `@sha256:`
pin; keep `oven/bun`'s tag in step with `.bun-version`.

Dependabot's Docker parser ignores `# syntax=` frontend directives in both Dockerfiles and YAML
descriptors, so the two BuildKit frontend digests in `deploy/sandbox/seshi-sandbox-kit/`
(`docker/dockerfile:1` in `seshi-sandbox-kit.dockerfile` and `docker/sandbox-kit:3` in
`seshi-sandbox-kit.yaml`) are bumped by hand when updating BuildKit or the sandbox-kit
frontend:

```sh
docker buildx imagetools inspect docker/dockerfile:1 --format '{{.Manifest.Digest}}{{"\n"}}'
docker buildx imagetools inspect docker/sandbox-kit:3 --format '{{.Manifest.Digest}}{{"\n"}}'
```

Update line 1 of each file with the new `@sha256:…` digest and run `sh scripts/sandbox-kit-smoke.sh`
to verify the built OCI descriptor annotations still match `seshi-sandbox-kit.yaml`.

Enable GitHub **immutable releases** in the repository settings (Settings → General → Releases)
so nobody can replace published `vX.Y.Z` tags or release assets after publication. Combined with
the committed Linux archive digests in `seshi-sandbox-kit.dockerfile`, this stops post-release
asset tampering when rebuilding the kit from a tag.

## Trying it locally

```sh
bun run release:build --target host            # dist/release/: this machine's archive, scripts, SHA256SUMS
bun run release:build                          # every target (downloads each target's Bun runtime)
bun run release:build --target host --compression 1 --no-extension   # faster: larger archives, no .vsix
bun run release:smoke dist/release/bin/darwin-arm64/seshi --keychain off
bun run release:npm --version "$(jq -r .version packages/ts/model/package.json)"   # dist/npm/
bun run release:publish-npm --dry-run
```

`--keychain off` keeps the smoke test away from your real keychain. To try an install script,
serve a release folder laid out as GitHub's (`latest/download/<asset>`):

```sh
bun run release:build --target host --out /tmp/site/latest/download
sh scripts/install/install.sh --base-url file:///tmp/site --dir /tmp/seshi-bin --no-modify-path
bun run scripts/release/serve-dir.ts /tmp/site 8765   # for install.ps1: -BaseUrl http://127.0.0.1:8765
```

`bun run test` covers all of this without the network: archives, checksums, every install
script path against file:// and local HTTP fixtures, the npm packages installed into a
temporary `node_modules` and run with Node, the libraries imported and type-checked, and the
host's real binary built, installed and smoke tested.

## PyPI

The Python client (`packages/py/client`) is published as `seshi` by the `pypi` job, after
`release` and beside `npm`: it checks out the release's tag, builds the wheel and sdist with
`uv build` (their version is the one `scripts/release-version.ts` wrote into
`src/seshi/_version.py`) and uploads them with `uv publish`. A file already on PyPI is skipped,
so the job can be re-run. To publish a release that is already cut (one from before the job
existed, or one whose upload failed), run the workflow by hand on `main` with its version:

```sh
gh workflow run ci.yml --ref main -f pypi_version=0.11.0
```

That runs the `pypi` job for tag `v0.11.0`, beside the usual test jobs; no release is cut.

It holds no token. PyPI trusts the workflow through trusted publishing: a publisher for the
project `seshi`, repository `dosu-ai/seshi`, workflow `ci.yml`, environment `pypi`, registered
as a "pending" publisher until the first upload creates the project, and an ordinary one after.
The job proves itself with GitHub's OIDC token (`id-token: write`) in the repository's `pypi`
environment, which only `main` may deploy to. A pending publisher does not reserve the name:
until the first release uploads it, anyone can register `seshi`. If the repository, the
workflow file or the environment is renamed, update the publisher on PyPI (the project's
Publishing page) to match, or the upload is refused.

## Before the first release

- **Names.** Every package is published under the `@dosu` scope (`@dosu/seshi`,
  `@dosu/seshi-<target>`, `@dosu/seshi-model`, `@dosu/seshi-client`): the `@seshi` scope is
  taken on npm. The workspace keeps its `@seshi/*` names, which are never published;
  `scripts/release/npm.ts` renames them, and the libraries' imports of each other, as it builds
  the packages. CI's `NPM_TOKEN` secret must be able to publish new packages to the `@dosu`
  scope. npm trusted publishing is set up per package, so it can replace the token only once
  each package exists.
- **The bare `seshi` name.** The launcher is also published as `seshi`, last, so `npm i -g
  seshi` works: the same manifest and `bin/seshi.js`, depending on the same
  `@dosu/seshi-<target>` packages. It is marked optional in `packages.json`, so if npm refuses
  it (CI's `NPM_TOKEN` limited to `@dosu`, or npm judging the name too close to another),
  `publish-npm` logs why and the release goes on. For it to publish, the token must be allowed
  to publish new packages outside `@dosu` as well. Until `seshi` is out, the docs name
  `@dosu/seshi` only.
- **Repository name.** `REPOSITORY` in `scripts/release/targets.ts` and the two install
  scripts name the repository, `dosu-ai/seshi` (a test keeps them equal). The release job's app
  token is scoped to the repository by name, which `ci.yml` reads from the event, so renaming
  the repository needs no change there; the image is `ghcr.io/dosu-ai/<repository>`.
- **Open VSX** (the Cursor extension). Create an Eclipse account, sign the Open VSX publisher
  agreement, create the `dosu` namespace (`bunx ovsx@1.3.0 create-namespace dosu -p <token>`)
  and claim it, and give CI an `OVSX_PAT` secret. Without it the `openvsx` job publishes
  nothing; the `.vsix` is still attached to each release, for installing by hand ("Install from
  VSIX…"). Cursor installs extensions from Open VSX through its own proxy, which scans new
  versions first, so a release can take a while to appear in Cursor. A verified publisher badge
  needs a homepage on the publisher's own domain that links the listing.
- **Runners.** The matrices use `ubuntu-24.04-arm` and `windows-11-arm`, which GitHub offers
  free to public repositories only, and `macos-15-intel` for Intel macOS.
