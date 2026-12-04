# Deploying seshi

seshi keeps every session in a bucket you own. You choose how much runs around that bucket: nothing
(local and serverless), one server you run yourself (a VM, Fargate, Kubernetes), or a server Dosu
runs for you. Every option uses the same bucket layout, so you can move between them later
([docs/serverless.md](../docs/serverless.md#switching-modes)).

## Which one?

1. **Just trying it, or one person?** [Local](#local). Nothing to deploy.
2. **A team that trusts its laptops and wants nothing to run?** [Serverless](#serverless): a
   bucket and one key per person.
3. **A team that needs company sign-in (OIDC), redaction a laptop cannot skip, private sessions,
   or one shared search index?** You need a server. Pick where it runs:
   - On AWS: [Fargate](#aws-fargate) is the reference deployment. If you already run EKS, use
     [EKS](#aws-eks).
   - On a managed platform, with no cloud account to run: [Render](#render), with the sessions in
     Cloudflare R2.
   - On any Kubernetes: the [Helm chart](#kubernetes-helm).
   - On one machine you already have: [Docker Compose](#a-single-vm-docker-compose).
4. **You don't want to run anything?** [Dosu-hosted seshi](#dosu-hosted).

| Option | What runs | Folder | Rough monthly cost (us-east-1) |
|---|---|---|---|
| [Local](#local) | Only the CLI on your laptop | none | $0 |
| [Serverless](#serverless) | A bucket; each laptop writes its own folder | [`tofu/aws/bucket`](tofu/aws/bucket), [`tofu/aws/members`](tofu/aws/members) | Under $5 for a small team (S3 storage and requests) |
| [AWS Fargate](#aws-fargate) | One ECS task behind an HTTPS load balancer | [`tofu/aws/fargate`](tofu/aws/fargate) | About $70: the task (1 vCPU, 4 GB) about $45, the load balancer about $22, plus S3. Add about $33 for a NAT gateway if the VPC has none |
| [AWS EKS](#aws-eks) | The Helm chart on your cluster, with Pod Identity | [`tofu/aws/eks`](tofu/aws/eks) | The pod's share of a node, about $22 for the load balancer, and about $2 for the index volume. Running a new cluster only for seshi adds $73 for EKS |
| [Render](#render) | One Render web service with a disk; the bucket in Cloudflare R2 | [`tofu/render/service`](tofu/render/service), [`tofu/cloudflare/bucket`](tofu/cloudflare/bucket) | About $28: Render's Standard plan $25, a 10 GB disk $2.50, and R2 at $0.015 per GB with no egress fees |
| [Kubernetes (Helm)](#kubernetes-helm) | The Helm chart on any cluster | [`helm/seshi`](helm/seshi) | Your cluster's cost for one pod (1 CPU, 2 to 4 GB) and a 20 GB volume |
| [A single VM (Docker Compose)](#a-single-vm-docker-compose) | One container, optionally with Caddy for TLS and a bundled bucket | [`compose`](compose) | The VM: $10 to $35 for 2 vCPU and 4 GB |
| [Dosu-hosted](#dosu-hosted) | Nothing on your side | none | See [dosu.dev](https://dosu.dev) |

## Security at a glance

| Option | Who holds bucket credentials | Who can read sessions | First admin token | TLS |
|---|---|---|---|---|
| Local | Your laptop | You | None needed | Not needed |
| Serverless | Every laptop, each with its own key scoped to its folder | Everyone in the `org` group; `own` members read only their own | None: IAM is the access control | S3's HTTPS; the bucket refuses plain HTTP |
| AWS Fargate | Only the task's IAM role, scoped to the bucket's prefix | Whoever the server's auth allows | `seshi admin init --secrets-to` writes it to Secrets Manager, never to logs | ACM certificate on the ALB; HTTP redirects to HTTPS |
| AWS EKS | Only the Pod Identity role, scoped to the bucket's prefix; the node's role is never used | Whoever the server's auth allows | The chart's bootstrap Job stores it in a Kubernetes Secret | ACM certificate on the ALB Ingress |
| Render | The service's environment (an R2 token scoped to the bucket) | Whoever the server's auth allows | `seshi admin init --secrets-to file:///data/…` in the service's Shell, never in the log | Render's managed certificate |
| Kubernetes (Helm) | The pod's workload identity, or keys in a Secret | Whoever the server's auth allows | The chart's bootstrap Job stores it in a Kubernetes Secret | Your Ingress or Gateway |
| Docker Compose | The VM's `.env` (mode 0600) | Whoever the server's auth allows | `seshi admin init --secrets-to file:///…` or printed once | Caddy with automatic HTTPS (`compose.tls.yaml`) |

Every server option follows the same rules:

- **One worker.** seshi runs exactly one instance with the worker role. The Fargate module runs
  one task and never starts a second one during a deploy, and a Render service with a disk runs
  one instance. The Helm chart runs one worker pod.
- **Long requests.** Load balancers wait at least 120 seconds (300 by default here) so large
  uploads and the first SQL queries can finish.
- **A disk for the search index.** The index lives in `/data`. If it is lost, seshi rebuilds it
  from the bucket. Fargate keeps it on the task's ephemeral storage (50 GB), Render on a disk, EKS
  and Helm on a persistent volume, and Compose on a Docker volume.
- **TLS in front.** Laptops send tokens, so serve seshi over HTTPS only.

## Local

Install the CLI and run it ([docs/install.md](../docs/install.md)). Sessions stay in a folder on
your laptop. No deploy needed.

## Serverless

There is no server. Each laptop runs the pipeline and writes its owner's folder of one shared
bucket ([docs/serverless.md](../docs/serverless.md)). On AWS,
[`tofu/examples/serverless-aws`](tofu/examples/serverless-aws) creates the bucket and one IAM user
per member in a group whose policy lets them write only their own folder. It then prints each
member's `seshi init` command.

## AWS Fargate

The reference deployment: [`tofu/examples/aws-fargate`](tofu/examples/aws-fargate) creates the
bucket ([`tofu/aws/bucket`](tofu/aws/bucket)) and the server ([`tofu/aws/fargate`](tofu/aws/fargate)).
The server is one ECS task behind an HTTPS ALB, its role scoped to the bucket, its logs in
CloudWatch, and a one-off task that runs `seshi admin init --secrets-to aws-sm://…`. After
`tofu apply`, run the `admin_init_command` output once, then read the tokens with
`read_tokens_command`.

## AWS EKS

For a cluster you already run: [`tofu/examples/aws-eks`](tofu/examples/aws-eks) creates the bucket
and [`tofu/aws/eks`](tofu/aws/eks) adds an IAM role for EKS Pod Identity scoped to the bucket, an
encrypted gp3 StorageClass for the index, and the Helm chart with an ALB Ingress. The cluster
needs the Pod Identity Agent add-on (or set `install_pod_identity_agent`), the EBS CSI driver, and
the AWS Load Balancer Controller for the Ingress.

## Render

[`tofu/examples/render`](tofu/examples/render) creates an R2 bucket and an API token scoped to it
([`tofu/cloudflare/bucket`](tofu/cloudflare/bucket)), and runs the released image as a Render web
service ([`tofu/render/service`](tofu/render/service)) with a disk at `/data` and Render's managed
TLS on your domain. After `tofu apply`, run the `admin_init_command` output once in the service's
Shell. It writes the first tokens to the disk, not to the log.

## Kubernetes (Helm)

[`helm/seshi`](helm/seshi) is the chart, published as `oci://ghcr.io/dosu-ai/charts/seshi`. It
works on any cluster, with presets for EKS, GKE and AKS load balancers and workload identity. See
its [README](helm/seshi/README.md).

## A single VM (Docker Compose)

[`compose`](compose) runs the released image with Docker Compose on one machine, with add-ons for
HTTPS through Caddy and a bundled S3-compatible bucket. See its [README](compose/README.md).

## Dosu-hosted

Dosu runs seshi for you. Go to [dosu.dev](https://dosu.dev).

## Using the OpenTofu modules

The modules are written for [OpenTofu](https://opentofu.org) (1.8 or later) and are organized by
provider, one folder for each: [`tofu/aws/bucket`](tofu/aws/bucket),
[`tofu/aws/members`](tofu/aws/members), [`tofu/aws/fargate`](tofu/aws/fargate),
[`tofu/aws/eks`](tofu/aws/eks), [`tofu/cloudflare/bucket`](tofu/cloudflare/bucket),
[`tofu/render/service`](tofu/render/service). Google Cloud and Azure modules will follow. Use them from git, pinned to a seshi release tag:

```hcl
module "bucket" {
  source = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/aws/bucket?ref=vX.Y.Z" # a seshi release tag
  name   = "acme-seshi"
}
```

A module at a release tag runs that release's image by default. The examples in
[`tofu/examples`](tofu/examples) are kept at the latest release: copy one, fill in
`terraform.tfvars` from its `terraform.tfvars.example`, and run `tofu init && tofu apply`. Each
module's variables and outputs are described in its `variables.tf` and `outputs.tf`.
`deploy/tofu/tests/check.sh` runs `tofu fmt`, `validate` and `tofu test` (with mock providers) on
every module, and `validate` on every example. CI runs it too.
