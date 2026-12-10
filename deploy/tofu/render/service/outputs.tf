output "url" {
  description = "Where laptops reach seshi (seshi login --server)."
  value       = var.custom_domain == null ? render_web_service.this.url : "https://${var.custom_domain}"
}

output "service_id" {
  description = "The Render service's id."
  value       = render_web_service.this.id
}

output "admin_init_command" {
  description = "Run once in the service's Shell (dashboard, or render ssh): makes the first admin token and the org key and writes them to the disk, mode 0600, instead of the log. Read them, keep them somewhere safe, then delete the file."
  value       = "seshi admin init --secrets-to file:///data/seshi-initial-admin.json && cat /data/seshi-initial-admin.json"
}
