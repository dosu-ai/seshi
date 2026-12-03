# seshi on Render: the released image as a web service, with a persistent disk at /data for the
# search index and Render's managed TLS. A service with a disk runs exactly one instance, which
# is what seshi's single worker needs; Render stops the old instance before starting the new one
# on a deploy, a short gap that laptops ride out (their uploads wait in the spool). Render lets a
# request run for up to 100 minutes, well over the 120 s seshi needs.
#
# The bucket is outside Render: an R2 bucket from cloudflare/bucket (no egress fees), or S3.

locals {
  scheme = split("://", var.store_url)[0]
  keys = local.scheme == "r2" ? {
    R2_ACCESS_KEY_ID     = var.store_access_key_id
    R2_SECRET_ACCESS_KEY = var.store_secret_access_key
    } : {
    AWS_ACCESS_KEY_ID     = var.store_access_key_id
    AWS_SECRET_ACCESS_KEY = var.store_secret_access_key
  }
  plain = merge(
    var.environment,
    # seshi listens on 7200; PORT tells Render where to route.
    { PORT = "7200", SESHI_STORE__URL = var.store_url },
    var.store_account_id == null ? {} : { SESHI_STORE__ACCOUNT_ID = var.store_account_id },
    var.store_endpoint == null ? {} : { SESHI_STORE__ENDPOINT = var.store_endpoint },
  )
}

resource "render_web_service" "this" {
  name   = var.name
  plan   = var.plan
  region = var.region
  # The image runs `seshi serve` (its entry point and command).
  health_check_path = "/healthz"
  num_instances     = 1

  max_shutdown_delay_seconds = 60

  runtime_source = {
    image = {
      image_url = var.image
      tag       = var.image_tag
    }
  }

  disk = {
    name       = "${var.name}-data"
    size_gb    = var.disk_size_gb
    mount_path = "/data"
  }

  env_vars = merge(
    { for k, v in local.plain : k => { value = v } },
    { for k, v in merge(local.keys, var.secret_environment) : k => { value = v } },
  )

  custom_domains = var.custom_domain == null ? null : [{ name = var.custom_domain }]
}
