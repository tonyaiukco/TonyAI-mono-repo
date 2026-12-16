locals {
  hosted_exception = try(jsondecode(file("${path.module}/../../config/hosted-qa-exception.json")), {})
  hosted_exception_valid = try(
    toset(keys(local.hosted_exception)) == toset(["subscription", "resource_group", "prefix", "backend_resource_group", "backend_storage_account"]) &&
    can(regex("^[a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12}$", local.hosted_exception.subscription)) &&
    local.hosted_exception.subscription != "00000000-0000-0000-0000-000000000000" &&
    local.hosted_exception.resource_group == "tonyai-qatmp-apps" &&
    local.hosted_exception.prefix == "tonyaiqt" &&
    local.hosted_exception.backend_resource_group == "tonyai-qatmp-tfstate" &&
    can(regex("^tonyaiqt[a-z0-9]{1,16}$", local.hosted_exception.backend_storage_account)), false
  )
}

locals {
  protected = jsondecode(file("${path.module}/../../config/deployment-policy.json")).selfhost_sweden_subscriptions
  # A missing or incomplete local allowlist never affects the QA path.
  production = try(jsondecode(file("${path.module}/../../config/hosted-production.local.json")), {})
  production_valid = try(
    toset(keys(local.production)) == toset([
      "subscription_id", "tenant_id", "owner_object_id", "environment", "location",
      "resource_group", "prefix", "registry_name", "vault_name", "backend_resource_group",
      "backend_storage_account", "supabase_org", "supabase_slug", "supabase_name", "qa_project_ref"
    ]) &&
    alltrue([for value in local.production : value == tostring(value) && !can(regex("(?i)placeholder|changeme|replace", value))]) &&
    local.production.subscription_id == local.hosted_exception.subscription &&
    contains(local.protected, local.production.subscription_id) &&
    local.production.location == "swedencentral" && local.production.environment == "production" &&
    local.production.resource_group == "tonyai-prod-apps" && local.production.prefix == "tonyaiprod" &&
    local.production.backend_resource_group == "tonyai-prod-tfstate" &&
    length(distinct([local.production.tenant_id, local.production.owner_object_id, local.production.subscription_id])) == 3 &&
    alltrue([for id in [local.production.tenant_id, local.production.owner_object_id] :
      can(regex("^[a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12}$", id)) && id != "00000000-0000-0000-0000-000000000000"
    ]) &&
    length(distinct([local.production.registry_name, local.production.vault_name, local.production.backend_storage_account])) == 3 &&
    alltrue([for name in [local.production.registry_name, local.production.vault_name, local.production.backend_storage_account] :
      can(regex("^tonyaiprod[a-z0-9]{4,14}$", name))
    ]) &&
    can(regex("^[A-Za-z0-9_-]+$", local.production.supabase_org)) &&
    can(regex("^[A-Za-z0-9_-]+$", local.production.supabase_slug)) &&
    can(regex("^tonyaiprod-production-[a-z0-9-]+$", local.production.supabase_name)) &&
    can(regex("^[a-z]{20}$", local.production.qa_project_ref)), false
  )
}
