# seshi on Kubernetes (Helm)

The seshi Helm chart lives here, next to the server it runs: [`seshi/`](seshi/) is the chart, and
its [README](seshi/README.md) covers installing and every value. Each new chart version that
merges to `main` is published to `oci://ghcr.io/dosu-ai/charts/seshi`:

```sh
helm install seshi oci://ghcr.io/dosu-ai/charts/seshi -n seshi --create-namespace -f values.yaml
```

Every other way to run seshi is in [deploy/](..).

## Working on the chart

A pull request that changes the chart bumps its `version` in `seshi/Chart.yaml`, and CI
(`.github/workflows/helm.yml`) checks that it did: a patch for a fix, a minor for a new value or
behavior. Before 1.0, never a major. `appVersion` is the seshi release the chart runs.

The checks run locally with `helm`, `docker` and `bun`, and `kubeconform` when it is on `PATH`.
The kind tests also need `kind`, `kubectl`, `curl`, and for `STORE=s3` the AWS CLI:

```sh
bun deploy/helm/scripts/seshi-check.ts        # lint, render, seshi config check, refused values, kubeconform
kind create cluster --name seshi-chart
deploy/helm/scripts/seshi-e2e.sh              # install against RustFS, bootstrap, upload, search, restart
STORE=az deploy/helm/scripts/seshi-e2e.sh     # the same against Azurite
STORE=gs deploy/helm/scripts/seshi-e2e.sh     # the same against fake-gcs-server
SEARCH=lance deploy/helm/scripts/seshi-e2e.sh # with the shared LanceDB index in the bucket (s3 and az)
```

`seshi-check.ts` runs the chart's own seshi release (`ghcr.io/dosu-ai/seshi:<appVersion>`) on
every config the chart renders. After each seshi release publishes its container image, the
`helm-bump` job in `.github/workflows/ci.yml` runs `scripts/helm-bump.ts` and opens a
`chore/helm-bump/<X.Y.Z>` pull request that moves `appVersion` to that release and bumps
`version`: a minor for a new seshi minor or major, a patch for a seshi patch. Close and reopen
that pull request to start its checks (GitHub starts none for a pull request a workflow opens
with `GITHUB_TOKEN`), and read the release notes before merging: a new server setting may belong
in the chart or this README. To make the same change by hand, run
`bun run scripts/helm-bump.ts --version <X.Y.Z> --write`.

The chart moved here from `dosu-ai/helm-charts` at version 0.11.0; the published package and its
address did not change.
