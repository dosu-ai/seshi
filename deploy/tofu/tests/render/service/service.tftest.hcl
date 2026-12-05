mock_provider "render" {}

variables {
  store_url               = "r2://acme-seshi/seshi"
  store_account_id        = "0123456789abcdef0123456789abcdef"
  store_access_key_id     = "key"
  store_secret_access_key = "secret"
  custom_domain           = "seshi.acme.com"
}

run "one_instance_with_a_disk" {
  command = plan

  assert {
    condition     = render_web_service.this.num_instances == 1
    error_message = "exactly one instance: one worker"
  }
  assert {
    condition     = render_web_service.this.disk.mount_path == "/data"
    error_message = "the index has a persistent disk"
  }
  assert {
    condition     = render_web_service.this.runtime_source.image.tag == var.image_tag
    error_message = "the image is pinned to the module's release"
  }
  assert {
    condition     = render_web_service.this.health_check_path == "/healthz"
    error_message = "one instance is health-checked on /healthz"
  }
  assert {
    condition     = contains(keys(render_web_service.this.env_vars), "R2_ACCESS_KEY_ID") && contains(keys(render_web_service.this.env_vars), "SESHI_STORE__ACCOUNT_ID")
    error_message = "an r2:// store gets R2 keys and the account"
  }
  assert {
    condition     = render_web_service.this.env_vars["PORT"].value == "7200"
    error_message = "Render routes to seshi's port"
  }
  assert {
    condition     = output.url == "https://seshi.acme.com"
    error_message = "the URL is HTTPS on the custom domain"
  }
}

run "s3_keys" {
  command = plan
  variables {
    store_url        = "s3://acme-seshi/seshi"
    store_account_id = null
  }

  assert {
    condition     = contains(keys(render_web_service.this.env_vars), "AWS_ACCESS_KEY_ID") && !contains(keys(render_web_service.this.env_vars), "R2_ACCESS_KEY_ID")
    error_message = "an s3:// store gets AWS keys"
  }
}

run "store_not_in_environment" {
  command = plan
  variables {
    environment = { SESHI_STORE__URL = "s3://other" }
  }
  expect_failures = [var.environment]
}
