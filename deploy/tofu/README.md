# OpenTofu modules for seshi

One folder per module, grouped by provider. [deploy/README.md](../README.md) says which deployment
to pick and how to use these from git at a release tag.

| Module | Makes |
|---|---|
| [`aws/bucket`](aws/bucket) | The S3 bucket: versioned, encrypted, private, TLS only. Outputs `store_url` and `server_policy_json` for the other modules |
| [`aws/members`](aws/members) | Serverless mode: one IAM user per member in a group that writes only their own folder, and each member's `seshi init` command |
| [`aws/fargate`](aws/fargate) | The server on ECS Fargate behind an HTTPS ALB, with a one-off `seshi admin init` task that writes the first tokens to Secrets Manager |
| [`aws/eks`](aws/eks) | The Helm chart on an existing EKS cluster, with a Pod Identity role and a StorageClass for the index |
| [`cloudflare/bucket`](cloudflare/bucket) | An R2 bucket and an API token scoped to it, with its S3 keys |
| [`render/service`](render/service) | The server as a Render web service, with a disk for the index and managed TLS |

| Example | Uses |
|---|---|
| [`examples/serverless-aws`](examples/serverless-aws) | `aws/bucket`, `aws/members` |
| [`examples/aws-fargate`](examples/aws-fargate) | `aws/bucket`, `aws/fargate`, and an ACM certificate validated in Route 53 |
| [`examples/aws-eks`](examples/aws-eks) | `aws/bucket`, `aws/eks` |
| [`examples/render`](examples/render) | `cloudflare/bucket`, `render/service` |

## Working on the modules

```sh
deploy/tofu/tests/check.sh   # tofu fmt -check, then init + validate + tofu test per module, then each example
```

Tests live in `tests/<provider>/<module>/` and use mock providers, so they need no cloud account.
Examples pin their module sources to a release tag (`?ref=vX.Y.Z`), and a module's default image
tag is marked `# seshi-release`. The release moves both to the new version
(`scripts/release-version.ts`), so don't edit them by hand.
