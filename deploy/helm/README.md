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
every config the chart renders. Each seshi release updates `Chart.yaml` via
`scripts/release-version.ts` and calls `.github/workflows/helm.yml` after `image` pushes
`ghcr.io/dosu-ai/seshi:<version>` to run the checks and publish the new chart version.

The chart moved here from `dosu-ai/helm-charts` at version 0.11.0; the published package and its
address did not change.
