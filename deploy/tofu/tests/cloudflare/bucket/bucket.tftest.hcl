mock_provider "cloudflare" {
  override_data {
    target = data.cloudflare_api_token_permission_groups_list.bucket_write
    values = {
      result = [{ id = "2efd5506f9c8494dacb1fa10a3e7d5b6", name = "Workers R2 Storage Bucket Item Write", category = "developer_platform", is_selectable = true, scopes = ["com.cloudflare.edge.r2.bucket"] }]
    }
  }
  mock_resource "cloudflare_api_token" {
    defaults = { id = "token-id", value = "token-value" }
  }
}

variables {
  account_id = "0123456789abcdef0123456789abcdef"
  name       = "acme-seshi"
}

run "bucket_and_scoped_token" {
  command = apply

  assert {
    condition     = output.store_url == "r2://acme-seshi/seshi"
    error_message = "store_url names the bucket and the prefix"
  }
  assert {
    condition     = keys(jsondecode(cloudflare_api_token.this[0].policies[0].resources)) == ["com.cloudflare.edge.r2.bucket.0123456789abcdef0123456789abcdef_default_acme-seshi"]
    error_message = "the token reaches only this bucket"
  }
  assert {
    condition     = output.access_key_id == "token-id"
    error_message = "the access key id is the token's id"
  }
  assert {
    condition     = output.secret_access_key == sha256("token-value")
    error_message = "the secret is the SHA-256 of the token's value"
  }
}

run "no_token" {
  command = plan
  variables {
    create_token = false
  }

  assert {
    condition     = output.access_key_id == null && length(cloudflare_api_token.this) == 0
    error_message = "no token unless asked"
  }
}

run "eu_jurisdiction" {
  command = plan
  variables {
    jurisdiction = "eu"
  }

  assert {
    condition     = output.endpoint == "https://0123456789abcdef0123456789abcdef.eu.r2.cloudflarestorage.com"
    error_message = "an EU bucket has its own endpoint"
  }
  assert {
    condition     = cloudflare_r2_bucket.this.location == null
    error_message = "no location hint outside the default jurisdiction"
  }
}
