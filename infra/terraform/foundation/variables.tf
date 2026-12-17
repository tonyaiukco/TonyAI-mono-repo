variable "config" {
  validation {
    condition = (
      !startswith(lower(var.config.registry_name), "tonyaiprod") &&
      !startswith(lower(var.config.vault_name), "tonyaiprod") &&
      !startswith(lower(var.config.resource_group), "tonyai-prod") &&
      !startswith(lower(var.config.prefix), "tonyaiprod") &&
      (
        (!contains(local.protected, lower(var.config.subscription_id)) &&
          !startswith(lower(var.config.resource_group), "tonyai-qatmp") && lower(var.config.prefix) != "tonyaiqt"
          ) || (local.hosted_exception_valid && try(
            var.config.subscription_id == local.hosted_exception.subscription &&
            var.config.resource_group == local.hosted_exception.resource_group &&
        var.config.prefix == local.hosted_exception.prefix && var.config.environment == "staging", false))
      )
      ) || (local.hosted_exception_valid && local.production_valid && try(
        alltrue([for key in ["subscription_id", "tenant_id", "environment", "resource_group", "prefix", "registry_name", "vault_name"] :
          var.config[key] == local.production[key]
        ]) &&
        var.config.owner_object_id == local.production.owner_object_id &&
        var.config.deployer_object_id == "" &&
        !var.config.registration_secret_ready && !var.config.apps_ready &&
        (try(
          local.permit.lane == "foundation" &&
          local.permit.owner_object_id == local.production.owner_object_id &&
          local.permit.inputs_sha256 == filesha256("${path.module}/release-inputs.json") &&
          local.permit.project_ref != local.production.qa_project_ref &&
          local.permit.source_sha == var.config.release_sha &&
          contains(["runtime", "mail", "certificates", "monitored", "availability"], local.permit.stage) &&
          var.config.runtime_secrets_ready &&
          (local.permit.stage == "runtime" ? var.config.email == null : (
            can(regex("^[a-z0-9-]+[.]tonyai[.]io$", var.config.email.custom_domain)) &&
            !contains(["qa.tonyai.io", "app.tonyai.io", "api.tonyai.io"], var.config.email.custom_domain) &&
            var.config.email.custom_domain_verified == var.config.smtp_secret_ready
          )) &&
          contains(["certificates", "monitored", "availability"], local.permit.stage) == var.config.smtp_secret_ready &&
          contains(["certificates", "monitored", "availability"], local.permit.stage) == try(var.config.public_hosts.certificates, false) &&
          (local.permit.stage == "availability") == var.config.availability_tests &&
          contains(["monitored", "availability"], local.permit.stage) == try(var.config.public_hosts.monitored, false) &&
          (contains(["monitored", "availability"], local.permit.stage) ? (
            var.config.monitoring.supabase_project_ref == local.permit.project_ref &&
            alltrue([for key in ["api_digest", "database_secret_version", "backend_secret_version"] :
              var.config.monitoring[key] == local.permit[key]
            ])
          ) : var.config.monitoring == null), false
          ) || (
          !var.config.runtime_secrets_ready && !var.config.smtp_secret_ready &&
          !var.config.availability_tests && var.config.email == null && var.config.monitoring == null &&
          !try(var.config.public_hosts.certificates, false)
      )), false)
    )
    error_message = "Hosted resources require an exact reviewed target. Production bootstrap is owner-only."
  }
  description = "Nonsecret owner configuration. Use a distinct group and backend account per environment."
  validation {
    condition = var.config.email == null ? var.config.prefix != "tonyaiqt" : (
      alltrue([for id in [var.config.email.client_id, var.config.email.principal_id, var.config.email.tenant_id] : can(regex("^[a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12}$", id)) && id != "00000000-0000-0000-0000-000000000000"]) &&
      var.config.email.tenant_id == var.config.tenant_id &&
      !contains([var.config.owner_object_id, var.config.deployer_object_id], var.config.email.principal_id) &&
      (!var.config.email.custom_domain_verified || var.config.email.custom_domain != null) &&
      (var.config.email.custom_domain == null ? true : length(var.config.email.custom_domain) <= 253 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.config.email.custom_domain))) &&
      can(regex("^[A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$", var.config.email.sender_username))
    )
    error_message = "Hosted QA needs nonsecret ACS identities in this tenant, a separate SMTP principal and an optional verified DNS domain."
  }
  type = object({
    subscription_id       = string
    tenant_id             = string
    environment           = string
    prefix                = string
    resource_group        = string
    registry_name         = string
    vault_name            = string
    repository            = string
    release_sha           = string
    owner_object_id       = string
    deployer_object_id    = optional(string, "")
    runtime_secrets_ready = optional(bool, false)
    smtp_secret_ready     = optional(bool, false)
    # Self-service registration: set once the owner has stored `registration-code`.
    registration_secret_ready = optional(bool, false)
    # LP2-04 design D4: opt-in, so an unrelated foundation apply never creates the tests.
    availability_tests = optional(bool, false)
    apps_ready         = optional(bool, false)
    email = optional(object({
      client_id              = string, principal_id = string, tenant_id = string
      custom_domain          = optional(string)
      custom_domain_verified = optional(bool, false)
      # Sender local part on the verified custom domain; ACS's default stays until it is verified.
      sender_username = optional(string, "DoNotReply")
    }))
    # LP2-04 design D2: hosts under the reviewed parent domain; certificates once the apps carry them.
    public_hosts = optional(object({
      web          = string, api = string
      certificates = optional(bool, false)
      # Set only after the application binds the hosts with SNI (runbook 11 step 9).
      monitored = optional(bool, false)
    }))
    monitoring = optional(object({
      operator_name           = string, operator_email = string,
      api_digest              = string, supabase_project_ref = string,
      database_secret_version = string, backend_secret_version = string
    }))
  })
  validation {
    condition     = contains(["staging", "production"], var.config.environment) && can(regex("^[a-z0-9]{3,12}$", var.config.prefix)) && can(regex("^[a-z0-9]{5,50}$", var.config.registry_name)) && can(regex("^[a-z][a-z0-9-]{1,22}[a-z0-9]$", var.config.vault_name)) && can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.config.repository)) && can(regex("^[a-f0-9]{40}$", var.config.release_sha))
    error_message = "Use explicit environment, safe names, repository and a full reviewed SHA."
  }
  validation {
    condition     = alltrue([for id in [var.config.subscription_id, var.config.tenant_id, var.config.owner_object_id] : can(regex("^[a-f0-9-]{36}$", id))]) && (var.config.deployer_object_id == "" || can(regex("^[a-f0-9-]{36}$", var.config.deployer_object_id))) && (!var.config.apps_ready || var.config.deployer_object_id != "")
    error_message = "Supply nonsecret UUIDs; app grants require a verified OIDC principal."
  }
  validation {
    condition = var.config.public_hosts == null ? true : (
      var.config.public_hosts.web != var.config.public_hosts.api &&
      (!contains(["tonyaiqt", "tonyaiprod"], var.config.prefix) || (
        var.config.public_hosts.web == (var.config.environment == "staging" ? "qa.tonyai.io" : "app.tonyai.io") &&
        var.config.public_hosts.api == (var.config.environment == "staging" ? "api.qa.tonyai.io" : "api.tonyai.io")
      )) &&
      alltrue([for host in [var.config.public_hosts.web, var.config.public_hosts.api] :
        length(host) <= 253 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+${replace(jsondecode(file("${path.module}/../../config/public-hosts.json")).parent_domain, ".", "\\.")}$", host))
      ])
    )
    error_message = "Public hosts must be distinct lowercase DNS names under the reviewed parent domain."
  }
  validation {
    condition     = var.config.public_hosts == null ? true : (!var.config.public_hosts.monitored || var.config.public_hosts.certificates)
    error_message = "Availability tests move to public hosts only after their certificates exist."
  }
  validation {
    condition = var.config.monitoring == null ? true : (
      var.config.runtime_secrets_ready &&
      can(regex("^[A-Za-z][A-Za-z0-9 ._-]{1,79}$", var.config.monitoring.operator_name)) &&
      can(regex("^[^@ <>]+@[^@ <>]+\\.[^@ <>]+$", var.config.monitoring.operator_email)) &&
      can(regex("^sha256:[a-f0-9]{64}$", var.config.monitoring.api_digest)) &&
      can(regex("^[a-z]{20}$", var.config.monitoring.supabase_project_ref)) &&
      alltrue([for version in [var.config.monitoring.database_secret_version, var.config.monitoring.backend_secret_version] : can(regex("^[a-f0-9]{32}$", version))])
    )
    error_message = "Monitoring needs runtime secret grants, a named operator/email, exact image and secret versions."
  }

}
locals {
  location   = "swedencentral"
  stem       = "${var.config.prefix}-${var.config.environment}"
  group_id   = "/subscriptions/${var.config.subscription_id}/resourceGroups/${var.config.resource_group}"
  tags       = { application = "TonyAI", environment = var.config.environment, task = "LP2-01" }
  identities = { api = "api", web = "web" }

}
