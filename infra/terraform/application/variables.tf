variable "foundation" {
  # Keep the target contract below independent of the release gate.
  validation {
    condition = var.foundation.environment != "production" || try(
      local.permit.lane == "application" && var.foundation.prefix == "tonyaiprod" &&
      local.permit.owner_object_id == local.production.owner_object_id &&
      local.permit.inputs_sha256 == filesha256("${path.module}/release-inputs.json") &&
      contains(["restricted", "bind", "tls", "open"], local.permit.stage) &&
      local.permit.project_ref != local.production.qa_project_ref &&
      local.permit.default_domain == var.foundation.default_domain &&
      (local.permit.stage == "restricted") == (var.foundation.public_hosts == null) &&
      contains(["tls", "open"], local.permit.stage) == try(var.foundation.public_hosts.bound, false) &&
      length(local.permit.allowed_ips) > 0 &&
      alltrue([for address in local.permit.allowed_ips : can(cidrnetmask(address)) && endswith(address, "/32")]), false
    )
    error_message = "Production requires a reviewed manual release stage and exact input binding."
  }
  validation {
    condition = (
      !startswith(lower(var.foundation.registry_name), "tonyaiprod") &&
      !startswith(lower(var.foundation.vault_name), "tonyaiprod") &&
      !startswith(lower(var.foundation.resource_group), "tonyai-prod") &&
      !startswith(lower(var.foundation.prefix), "tonyaiprod") &&
      (
        (!contains(local.protected, lower(var.foundation.subscription_id)) &&
          !startswith(lower(var.foundation.resource_group), "tonyai-qatmp") && lower(var.foundation.prefix) != "tonyaiqt"
          ) || (local.hosted_exception_valid && try(
            var.foundation.subscription_id == local.hosted_exception.subscription &&
            var.foundation.resource_group == local.hosted_exception.resource_group &&
        var.foundation.prefix == local.hosted_exception.prefix && var.foundation.environment == "staging", false))
      )
      ) || (local.hosted_exception_valid && local.production_valid && try(
        alltrue([for key in ["subscription_id", "tenant_id", "environment", "resource_group", "prefix", "registry_name", "vault_name"] :
          var.foundation[key] == local.production[key]
        ]) &&
      (!try(var.foundation.public_hosts.bound, false) || can(local.permit.stage)), false)
    )
    error_message = "Hosted resources require an exact reviewed target. Production bootstrap is owner-only."
  }
  type = object({
    subscription_id = string, tenant_id = string, environment = string,
    resource_group  = string, prefix = string, registry_name = string,
    vault_name      = string, default_domain = string
    # LP2-04: custom hosts under the reviewed parent domain; bound = TLS live (see design D2).
    public_hosts = optional(object({ web = string, api = string, bound = bool }))
  })
  validation {
    condition     = contains(["staging", "production"], var.foundation.environment) && can(regex("^[a-z0-9-]+\\.swedencentral\\.azurecontainerapps\\.io$", var.foundation.default_domain)) && can(regex("^[a-z0-9]{3,12}$", var.foundation.prefix)) && can(regex("^[a-z0-9]{5,50}$", var.foundation.registry_name)) && can(regex("^[a-z][a-z0-9-]{1,22}[a-z0-9]$", var.foundation.vault_name))
    error_message = "Application must target the reviewed EU foundation contract."
  }
  validation {
    condition = var.foundation.public_hosts == null ? true : (
      var.foundation.public_hosts.web != var.foundation.public_hosts.api &&
      (!contains(["tonyaiqt", "tonyaiprod"], var.foundation.prefix) || (
        var.foundation.public_hosts.web == (var.foundation.environment == "staging" ? "qa.tonyai.io" : "app.tonyai.io") &&
        var.foundation.public_hosts.api == (var.foundation.environment == "staging" ? "api.qa.tonyai.io" : "api.tonyai.io")
      )) &&
      alltrue([for host in [var.foundation.public_hosts.web, var.foundation.public_hosts.api] :
        length(host) <= 253 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+${replace(jsondecode(file("${path.module}/../../config/public-hosts.json")).parent_domain, ".", "\\.")}$", host))
      ])
    )
    error_message = "Public hosts must be distinct lowercase DNS names under the reviewed parent domain."
  }
}
variable "release" {
  validation {
    condition = var.foundation.environment != "production" || !can(local.permit.stage) || try(
      local.permit.project_ref == var.release.supabase_project_ref &&
      alltrue([for key in ["source_sha", "api_digest", "web_digest", "database_secret_version", "backend_secret_version"] :
        local.permit[key] == var.release[key]
      ]) &&
      var.release.registration == null &&
      (local.permit.stage == "open" || var.release.storage_cleanup_hold) &&
      (contains(["tls", "open"], local.permit.stage) ? (
        var.release.mail.host == "smtp.azurecomm.net" && var.release.mail.port == 587 &&
        !var.release.mail.secure && var.release.mail.user == "tonyaiprod-production-smtp" &&
        !contains(["qa.tonyai.io", "app.tonyai.io", "api.tonyai.io"], split("@", var.release.mail.from)[1]) &&
        can(regex("^[^@]+@[a-z0-9-]+[.]tonyai[.]io$", var.release.mail.from))
    ) : var.release.mail == null), false)
    error_message = "The protected project, artifact digests, versions and SMTP settings must match the production stage."
  }

  description = "Versioned, nonsecret release input; reused unchanged for rollback."
  type = object({
    source_sha              = string, release_id = string, supabase_project_ref = string,
    api_digest              = string, web_digest = string,
    database_secret_version = string, backend_secret_version = string,
    mail = optional(object({
      host = string, port = number, secure = bool, user = string,
      from = string, password_secret_version = string
    }))
    # Self-service registration: the exact version of the `registration-code`
    # secret, and whether this environment may register over the placeholder
    # KVKK notice. Absent: no registration, and no setting reaches the API.
    registration = optional(object({
      code_secret_version = string, allow_placeholder_consent = bool
    }))
    # The evidence assistant (inc29-evidence-assistant, D8): its emergency switch
    # and its tolerance, plain values. Absent: the API's defaults (on, 1%), and no
    # setting reaches it.
    review_ancestor_routing = optional(bool)
    # Release capabilities switched on, by name from one closed list. Absent: none,
    # and no setting reaches the API.
    enabled_capabilities = optional(list(string))
    evidence_assistant = optional(object({
      enabled = bool, tolerance_percent = number
    }))
    runtime_limits       = optional(map(number), {})
    storage_cleanup_hold = bool, storage_sweep_interval_seconds = number
  })
  validation {
    condition     = alltrue([for digest in [var.release.api_digest, var.release.web_digest] : can(regex("^sha256:[a-f0-9]{64}$", digest))]) && alltrue([for version in [var.release.database_secret_version, var.release.backend_secret_version] : can(regex("^[a-f0-9]{32}$", version))]) && can(regex("^[a-z]{20}$", var.release.supabase_project_ref)) && can(regex("^[a-f0-9]{40}$", var.release.source_sha)) && can(regex("^[a-z][a-z0-9-]{0,29}$", var.release.release_id))
    error_message = "Use immutable digests, exact enabled vault versions, a project ref, full source SHA and unique revision suffix."
  }
  validation {
    condition     = var.release.storage_sweep_interval_seconds >= 1 && var.release.storage_sweep_interval_seconds <= 86400 && floor(var.release.storage_sweep_interval_seconds) == var.release.storage_sweep_interval_seconds
    error_message = "Storage sweep interval must be an integer from 1 to 86400 seconds."
  }
  validation {
    condition = alltrue([for k, v in var.release.runtime_limits :
      contains(keys(jsondecode(file("${path.module}/../../config/runtime-limits.json"))), k)
      && v >= 1 && v <= 2147483647 && floor(v) == v
    ])
    error_message = "Runtime limits accept only registered positive integer budgets."
  }

  validation {
    condition = var.release.mail == null ? true : (
      can(regex("^[a-z0-9][a-z0-9.-]*[a-z0-9]$", var.release.mail.host)) &&
      strcontains(var.release.mail.host, ".") && !endswith(var.release.mail.host, ".localhost") &&
      !can(regex("^[0-9.]+$", var.release.mail.host)) && length(var.release.mail.host) <= 253 &&
      var.release.mail.port >= 1 && var.release.mail.port <= 65535 && floor(var.release.mail.port) == var.release.mail.port &&
      can(regex("^[^\\s<>]{1,256}$", var.release.mail.user)) &&
      can(regex("^[^\\s<>@]+@[^\\s<>@]+\\.[^\\s<>@]+$", var.release.mail.from)) &&
      can(regex("^[a-f0-9]{32}$", var.release.mail.password_secret_version))
    )
    error_message = "Mail needs a provider DNS host, valid port, username, sender and exact Key Vault password version."
  }
  # The placeholder notice only where no real customer registers: a production
  # release cannot be planned that opens registration over it.
  validation {
    condition = var.release.registration == null ? true : (
      can(regex("^[a-f0-9]{32}$", var.release.registration.code_secret_version)) &&
      (!var.release.registration.allow_placeholder_consent || var.foundation.environment == "staging")
    )
    error_message = "Registration needs the exact Key Vault version of its code; the placeholder notice may be allowed on staging only."
  }
  # The API's own tolerance shape (evidence-assistant-config.ts): a value it
  # would refuse at boot is refused at plan.
  validation {
    condition = var.release.evidence_assistant == null ? true : (
      var.release.evidence_assistant.enabled != null &&
      can(regex("^(?:100(?:\\.0{1,2})?|[0-9]{1,2}(?:\\.[0-9]{1,2})?)$", tostring(var.release.evidence_assistant.tolerance_percent)))
    )
    error_message = "The evidence assistant needs its switch and a tolerance from 0 to 100 with at most two decimals."
  }
  # The API's own closed list (release-capabilities.ts): a name it would refuse at boot is refused at plan.
  validation {
    condition = var.release.enabled_capabilities == null ? true : (
      length(var.release.enabled_capabilities) > 0 &&
      length(distinct(var.release.enabled_capabilities)) == length(var.release.enabled_capabilities) &&
      alltrue([for name in var.release.enabled_capabilities : contains(["natural_gas_v31"], name)])
    )
    error_message = "Enabled capabilities are known names, each once; leave the field out to enable none."
  }
}
# Operational settings are plain values, never Key Vault secrets.
locals {
  stem           = "${var.foundation.prefix}-${var.foundation.environment}"
  group_id       = "/subscriptions/${var.foundation.subscription_id}/resourceGroups/${var.foundation.resource_group}"
  environment_id = "${local.group_id}/providers/Microsoft.App/managedEnvironments/${local.stem}-env"
  registry       = "${var.foundation.registry_name}.azurecr.io"
  generated_web  = "https://${local.stem}-web.${var.foundation.default_domain}"
  public_hosts   = var.foundation.public_hosts == null ? {} : { api = var.foundation.public_hosts.api, web = var.foundation.public_hosts.web }
  bound          = try(var.foundation.public_hosts.bound, false)
  web_origin     = local.bound ? "https://${local.public_hosts.web}" : local.generated_web
  # The generated host keeps serving after binding, so it stays an allowed CORS origin.
  cors_origins = join(",", distinct([local.web_origin, local.generated_web]))
  # Disabled until the foundation's managed certificate exists, then SNI with it (design D2).
  custom_domains = { for kind, host in local.public_hosts : kind => [merge(
    { name = host, bindingType = local.bound ? "SniEnabled" : "Disabled" },
    { for key, id in { certificateId = "${local.environment_id}/managedCertificates/${local.stem}-${kind}-cert" } : key => id if local.bound }
  )] }
  supabase_url    = "https://${var.release.supabase_project_ref}.supabase.co"
  identity_ids    = { for kind in ["api", "web"] : kind => "${local.group_id}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${local.stem}-${kind}" }
  secret_versions = merge({ database-url = var.release.database_secret_version, supabase-service-role-key = var.release.backend_secret_version }, var.release.mail == null ? {} : { smtp-password = var.release.mail.password_secret_version }, var.release.registration == null ? {} : { registration-code = var.release.registration.code_secret_version })
  runtime_limits  = merge(jsondecode(file("${path.module}/../../config/runtime-limits.json")), var.release.runtime_limits)
  mail_env = var.release.mail == null ? [] : [
    { name = "SMTP_HOST", value = var.release.mail.host },
    { name = "SMTP_PORT", value = tostring(var.release.mail.port) },
    { name = "SMTP_SECURE", value = tostring(var.release.mail.secure) },
    { name = "SMTP_USER", value = var.release.mail.user },
    { name = "SMTP_PASSWORD", secretRef = "smtp-password" },
    { name = "MAIL_FROM", value = var.release.mail.from },
    { name = "APP_URL", value = local.web_origin }
  ]
  # The code only ever as a secret reference; the allowance always explicit, so
  # the readback compares one exact value.
  registration_env = var.release.registration == null ? [] : [
    { name = "REGISTRATION_CODE", secretRef = "registration-code" },
    { name = "REGISTRATION_ALLOW_PLACEHOLDER_CONSENT", value = tostring(var.release.registration.allow_placeholder_consent) }
  ]
  # Both always emitted when the block is present, so the readback compares exact values.
  review_routing_env = var.release.review_ancestor_routing == null ? [] : [
    { name = "REVIEW_ANCESTOR_ROUTING", value = tostring(var.release.review_ancestor_routing) }
  ]
  enabled_capabilities_env = var.release.enabled_capabilities == null ? [] : [
    { name = "ENABLED_CAPABILITIES", value = join(",", var.release.enabled_capabilities) }
  ]
  evidence_assistant_env = var.release.evidence_assistant == null ? [] : [
    { name = "EVIDENCE_ASSISTANT", value = var.release.evidence_assistant.enabled ? "on" : "off" },
    { name = "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT", value = tostring(var.release.evidence_assistant.tolerance_percent) }
  ]
  api_env = concat([
    { name = "NODE_ENV", value = "production" }, { name = "PORT", value = "3001" },
    { name = "NODE_OPTIONS", value = "--max-old-space-size=768" },
    { name = "PROXY_MODE", value = "azure" }, { name = "AZURE_INGRESS_ONLY", value = "true" },
    { name = "STORAGE_CLEANUP_HOLD", value = var.release.storage_cleanup_hold ? "1" : "0" },
    { name = "STORAGE_SWEEP_INTERVAL_SECONDS", value = tostring(var.release.storage_sweep_interval_seconds) },
    { name = "LOG_FORMAT", value = "json" }, { name = "SUPABASE_URL", value = local.supabase_url },
    { name = "SUPABASE_JWT_SCHEME", value = "jwks" }, { name = "WEB_ORIGIN", value = local.cors_origins },
    { name = "DATABASE_URL", secretRef = "database-url" },
    { name = "SUPABASE_SERVICE_ROLE_KEY", secretRef = "supabase-service-role-key" }
  ], local.mail_env, local.registration_env, local.evidence_assistant_env, local.review_routing_env, local.enabled_capabilities_env, [for k, v in local.runtime_limits : { name = k, value = tostring(v) }])
  web_env = [
    { name = "NODE_ENV", value = "production" }, { name = "PORT", value = "3000" },
    { name = "HOSTNAME", value = "0.0.0.0" }, { name = "SUPABASE_URL_INTERNAL", value = local.supabase_url }
  ]
}
