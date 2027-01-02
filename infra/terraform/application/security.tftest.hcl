mock_provider "azapi" {}
variables {
  foundation = {
    subscription_id = "00000000-0000-0000-0000-000000000001"
    tenant_id       = "00000000-0000-0000-0000-000000000002"
    environment     = "staging"
    resource_group  = "tonyai-staging"
    prefix          = "tonyai"
    registry_name   = "tonyaistaging"
    vault_name      = "tonyai-staging-kv"
    default_domain  = "example.swedencentral.azurecontainerapps.io"
  }
  release = {
    source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    release_id                     = "r001"
    supabase_project_ref           = "abcdefghijklmnopqrst"
    api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    storage_cleanup_hold           = false
    storage_sweep_interval_seconds = 300
  }
}
run "application_security_contract" {
  command = plan
  assert {
    condition     = azapi_resource.app["api"].body.properties.configuration.ingress.allowInsecure == false && length(azapi_resource.app["web"].body.properties.configuration.secrets) == 0
    error_message = "HTTPS and secret-free web must remain enforced."
  }
  assert {
    condition     = alltrue([for s in azapi_resource.app["api"].body.properties.configuration.secrets : can(regex("/secrets/[a-z-]+/[a-f0-9]{32}$", s.keyVaultUrl)) && !can(s.value)])
    error_message = "Only exact Key Vault version references may enter state."
  }
  assert {
    condition     = endswith(azapi_resource.app["api"].body.properties.template.containers[0].image, var.release.api_digest) && azapi_resource.app["api"].body.properties.template.revisionSuffix == var.release.release_id
    error_message = "Release digest and revision must be immutable inputs."
  }
  assert {
    condition     = azapi_resource.app["api"].body.properties.template.scale.minReplicas == 1 && azapi_resource.app["api"].body.properties.template.scale.maxReplicas == 1 && azapi_resource.app["web"].body.properties.template.scale.minReplicas == 1 && azapi_resource.app["web"].body.properties.template.scale.maxReplicas == 2 && alltrue([for app in azapi_resource.app : length(app.body.properties.template.containers[0].probes) == 3])
    error_message = "Consumption scaling and process probes are required."
  }
}
run "runtime_auth_and_origin_pins" {
  command = plan
  assert {
    condition     = { for item in azapi_resource.app["api"].body.properties.template.containers[0].env : item.name => try(item.value, "") }["SUPABASE_JWT_SCHEME"] == "jwks" && { for item in azapi_resource.app["api"].body.properties.template.containers[0].env : item.name => try(item.value, "") }["WEB_ORIGIN"] == "https://tonyai-staging-web.example.swedencentral.azurecontainerapps.io"
    error_message = "Cloud JWKS scheme and exact CORS origin must be pinned."
  }
  assert {
    condition     = alltrue([for item in azapi_resource.app["api"].body.properties.template.containers[0].env : !contains(["ALLOW_INSECURE_LOCAL_AUTH", "SUPABASE_JWT_SECRET"], item.name)]) && !contains([for item in azapi_resource.app["api"].body.properties.template.containers[0].env : item.name], "DIRECT_URL") && { for item in azapi_resource.app["api"].body.properties.template.containers[0].env : item.name => try(item.secretRef, "") }["DATABASE_URL"] == "database-url"
    error_message = "No local auth bypass or migration credential may reach runtime."
  }
  assert {
    condition     = endswith(azapi_resource.app["web"].body.properties.template.containers[0].image, var.release.web_digest)
    error_message = "The selected web digest must be deployed exactly."
  }
}
run "mutable_image_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "latest"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
    }
  }
  expect_failures = [var.release]
}

run "readiness_and_storage_settings" {
  command = plan
  assert {
    condition     = { for probe in azapi_resource.app["api"].body.properties.template.containers[0].probes : probe.type => probe.httpGet.path } == { Startup = "/api/v1/health", Liveness = "/api/v1/health", Readiness = "/api/v1/health/ready" }
    error_message = "Only readiness may depend on DB and Storage."
  }
  assert {
    condition     = { for item in azapi_resource.app["api"].body.properties.template.containers[0].env : item.name => try(item.value, "") }["STORAGE_CLEANUP_HOLD"] == "0" && { for item in azapi_resource.app["api"].body.properties.template.containers[0].env : item.name => try(item.value, "") }["STORAGE_SWEEP_INTERVAL_SECONDS"] == "300"
    error_message = "Storage settings must remain plain release inputs."
  }
}

run "runtime_override_boundary" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { RATE_READ_PER_MINUTE = 1 }
    }
  }
  assert {
    condition     = lookup({ for item in azapi_resource.app["api"].body.properties.template.containers[0].env : item.name => try(item.value, "") }, "RATE_READ_PER_MINUTE", "missing") == "1"
    error_message = "Reviewed override must reach the runtime contract."
  }
}

run "zero_runtime_limit_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { RATE_READ_PER_MINUTE = 0 }
    }
  }
  expect_failures = [var.release]
}

run "unknown_runtime_limit_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { TYPO = 1 }
    }
  }
  expect_failures = [var.release]
}

run "incompatible_runtime_budgets_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { DB_CONNECTION_LIMIT = 2 }
    }
  }
  expect_failures = [azapi_resource.app]
}

run "runtime_resource_contract" {
  command = plan
  assert {
    condition     = alltrue([for k, v in local.runtime_limits : lookup({ for item in azapi_resource.app["api"].body.properties.template.containers[0].env : item.name => try(item.value, "") }, k, "missing") == tostring(v)])
    error_message = "Every runtime budget must reach the API container."
  }
  assert {
    condition     = alltrue([for k, v in { NODE_OPTIONS = "--max-old-space-size=768", PROXY_MODE = "azure", AZURE_INGRESS_ONLY = "true" } : lookup({ for item in azapi_resource.app["api"].body.properties.template.containers[0].env : item.name => try(item.value, "") }, k, "missing") == v])
    error_message = "Heap and ingress trust must reach the container."
  }
  assert {
    condition     = azapi_resource.app["api"].body.properties.template.containers[0].resources.cpu == 1 && azapi_resource.app["api"].body.properties.template.containers[0].resources.memory == "2Gi" && azapi_resource.app["api"].body.properties.configuration.activeRevisionsMode == "Single" && azapi_resource.app["api"].body.properties.template.terminationGracePeriodSeconds == 120
    error_message = "Resource, revision and grace bounds are part of the release."
  }
}
run "fractional_runtime_limit_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { RATE_READ_PER_MINUTE = 1.5 }
    }
  }
  expect_failures = [var.release]
}

run "grace_runtime_limit_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { SHUTDOWN_GRACE_MS = 109999 }
    }
  }
  expect_failures = [azapi_resource.app]
}

run "upload_runtime_limit_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { UPLOAD_USER_CONCURRENCY = 3 }
    }
  }
  expect_failures = [azapi_resource.app]
}

run "headers_runtime_limit_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { HTTP_HEADERS_TIMEOUT_MS = 30001 }
    }
  }
  expect_failures = [azapi_resource.app]
}

run "mutation_runtime_limit_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { MUTATION_USER_CONCURRENCY = 3 }
    }
  }
  expect_failures = [azapi_resource.app]
}

run "import_runtime_limit_rejected" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      runtime_limits                 = { IMPORT_CONCURRENCY = 4 }
    }
  }
  expect_failures = [azapi_resource.app]
}

run "mail_absent_is_unconfigured" {
  command = plan
  assert {
    condition     = !contains([for e in local.api_env : e.name], "APP_URL") && !contains(keys(local.secret_versions), "smtp-password")
    error_message = "No partial mail settings before the provider decision."
  }
}
run "mail_api_only_exact_reference" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      mail = {
        host = "smtp.example.invalid", port = 587, secure = false, user = "synthetic-user",
        from = "sender@example.invalid", password_secret_version = "cccccccccccccccccccccccccccccccc"
      }
    }
  }
  assert {
    condition     = alltrue([for k, v in { SMTP_HOST = "smtp.example.invalid", SMTP_PORT = "587", SMTP_SECURE = "false", SMTP_USER = "synthetic-user", MAIL_FROM = "sender@example.invalid", APP_URL = "https://tonyai-staging-web.example.swedencentral.azurecontainerapps.io" } : lookup({ for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.name => try(e.value, "") }, k, "missing") == v])
    error_message = "All plain mail settings must reach the API together, bound to its web origin."
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.secretRef if e.name == "SMTP_PASSWORD"] == ["smtp-password"] && alltrue([for e in local.mail_env : !can(e.value) if e.name == "SMTP_PASSWORD"])
    error_message = "SMTP password must only be a secret reference."
  }
  assert {
    condition     = [for s in azapi_resource.app["api"].body.properties.configuration.secrets : s.keyVaultUrl if s.name == "smtp-password"] == ["https://tonyai-staging-kv.vault.azure.net/secrets/smtp-password/cccccccccccccccccccccccccccccccc"] && alltrue([for s in azapi_resource.app["api"].body.properties.configuration.secrets : s.identity == local.identity_ids["api"] && !can(s.value)]) && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : !contains(["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASSWORD", "MAIL_FROM", "APP_URL"], e.name)]) && length(azapi_resource.app["web"].body.properties.configuration.secrets) == 0
    error_message = "SMTP stays scoped to the API identity and exact vault version, never the web."
  }
}

run "registration_absent_is_unconfigured" {
  command = plan
  assert {
    condition     = alltrue([for e in local.api_env : !contains(["REGISTRATION_CODE", "REGISTRATION_ALLOW_PLACEHOLDER_CONSENT"], e.name)]) && !contains(keys(local.secret_versions), "registration-code") && length(azapi_resource.app["api"].body.properties.configuration.secrets) == 2
    error_message = "A release that names no registration settings must give the API none."
  }
}
run "registration_api_only_exact_reference" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      registration                   = { code_secret_version = "dddddddddddddddddddddddddddddddd", allow_placeholder_consent = true }
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.secretRef if e.name == "REGISTRATION_CODE"] == ["registration-code"] && alltrue([for e in local.registration_env : !can(e.value) if e.name == "REGISTRATION_CODE"])
    error_message = "The registration code must only be a secret reference."
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "REGISTRATION_ALLOW_PLACEHOLDER_CONSENT"] == ["true"]
    error_message = "The placeholder allowance must reach the API exactly as released."
  }
  assert {
    condition     = [for s in azapi_resource.app["api"].body.properties.configuration.secrets : s.keyVaultUrl if s.name == "registration-code"] == ["https://tonyai-staging-kv.vault.azure.net/secrets/registration-code/dddddddddddddddddddddddddddddddd"] && alltrue([for s in azapi_resource.app["api"].body.properties.configuration.secrets : s.identity == local.identity_ids["api"] && !can(s.value)]) && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : !contains(["REGISTRATION_CODE", "REGISTRATION_ALLOW_PLACEHOLDER_CONSENT"], e.name)]) && length(azapi_resource.app["web"].body.properties.configuration.secrets) == 0
    error_message = "The registration code stays scoped to the API identity and exact vault version, never the web."
  }
}

run "registration_allowance_off_is_explicit" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      registration                   = { code_secret_version = "dddddddddddddddddddddddddddddddd", allow_placeholder_consent = false }
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "REGISTRATION_ALLOW_PLACEHOLDER_CONSENT"] == ["false"]
    error_message = "An allowance that is off must be stated, not omitted."
  }
}

run "production_refused_without_placeholder" {
  command = plan
  variables {
    foundation = merge(var.foundation, { environment = "production" })
    release = merge(var.release, {
      registration = { code_secret_version = "dddddddddddddddddddddddddddddddd", allow_placeholder_consent = false }
    })
  }
  expect_failures = [var.foundation]
}

run "registration_without_placeholder_secret_scope" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      registration                   = { code_secret_version = "dddddddddddddddddddddddddddddddd", allow_placeholder_consent = false }
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.secretRef if e.name == "REGISTRATION_CODE"] == ["registration-code"] && alltrue([for e in local.registration_env : !can(e.value) if e.name == "REGISTRATION_CODE"])
    error_message = "The registration code must only be a secret reference."
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "REGISTRATION_ALLOW_PLACEHOLDER_CONSENT"] == ["false"]
    error_message = "The placeholder allowance must reach the API exactly as released."
  }
  assert {
    condition     = [for s in azapi_resource.app["api"].body.properties.configuration.secrets : s.keyVaultUrl if s.name == "registration-code"] == ["https://tonyai-staging-kv.vault.azure.net/secrets/registration-code/dddddddddddddddddddddddddddddddd"] && alltrue([for s in azapi_resource.app["api"].body.properties.configuration.secrets : s.identity == local.identity_ids["api"] && !can(s.value)]) && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : !contains(["REGISTRATION_CODE", "REGISTRATION_ALLOW_PLACEHOLDER_CONSENT"], e.name)]) && length(azapi_resource.app["web"].body.properties.configuration.secrets) == 0
    error_message = "The registration code stays scoped to the API identity and exact vault version, never the web."
  }
}

run "production_refused_with_placeholder" {
  command = plan
  variables {
    foundation = merge(var.foundation, { environment = "production" })
    release = merge(var.release, {
      registration = { code_secret_version = "dddddddddddddddddddddddddddddddd", allow_placeholder_consent = true }
    })
  }
  # Foundation validation stops Terraform before it evaluates the release.
  expect_failures = [var.foundation]
}

run "registration_version_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      registration                   = { code_secret_version = "latest", allow_placeholder_consent = true }
    }
  }
  expect_failures = [var.release]
}

run "registration_code_value_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      registration                   = { code_secret_version = "aB3x9", allow_placeholder_consent = true }
    }
  }
  expect_failures = [var.release]
}

# Release capabilities: absent means no setting; present, the names reach the API alone;
# a name the API would refuse at boot is refused at plan.
run "enabled_capabilities_absent_are_unconfigured" {
  command = plan
  assert {
    condition     = alltrue([for e in local.api_env : e.name != "ENABLED_CAPABILITIES"])
    error_message = "A release that enables no capability must give the API no setting."
  }
}
run "enabled_capabilities_reach_the_api_only" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      enabled_capabilities           = ["natural_gas_v31"]
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "ENABLED_CAPABILITIES"] == ["natural_gas_v31"] && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : e.name != "ENABLED_CAPABILITIES"])
    error_message = "Enabled capabilities must reach the API exactly as released, and never the web."
  }
}
run "unknown_capabilities_are_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      enabled_capabilities           = ["scope3"]
    }
  }
  expect_failures = [var.release]
}
run "repeated_capabilities_are_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      enabled_capabilities           = ["natural_gas_v31", "natural_gas_v31"]
    }
  }
  expect_failures = [var.release]
}
run "empty_capabilities_are_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      enabled_capabilities           = []
    }
  }
  expect_failures = [var.release]
}

# The evidence assistant (inc29-evidence-assistant task 10.1, D8): absent means no
# setting; present, both values are emitted exactly, off explicitly; a tolerance
# the API would refuse at boot is refused at plan.
run "evidence_assistant_absent_is_unconfigured" {
  command = plan
  assert {
    condition     = alltrue([for e in local.api_env : !contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)])
    error_message = "A release that names no evidence assistant settings must give the API none."
  }
}
run "evidence_assistant_off_is_explicit_and_exact" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = false, tolerance_percent = 1.25 }
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT"] == ["off"] && [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"] == ["1.25"]
    error_message = "Both evidence assistant settings must reach the API exactly as released."
  }
  assert {
    condition     = alltrue([for e in azapi_resource.app["api"].body.properties.template.containers[0].env : !can(e.secretRef) if contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)]) && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : !contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)])
    error_message = "The evidence assistant settings are plain values on the API only, never on the web."
  }
}
run "evidence_assistant_on_with_a_whole_tolerance" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = true, tolerance_percent = 1 }
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT"] == ["on"] && [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"] == ["1"]
    error_message = "Both evidence assistant settings must reach the API exactly as released."
  }
  assert {
    condition     = alltrue([for e in azapi_resource.app["api"].body.properties.template.containers[0].env : !can(e.secretRef) if contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)]) && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : !contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)])
    error_message = "The evidence assistant settings are plain values on the API only, never on the web."
  }
}
run "evidence_assistant_tolerance_bounds" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = true, tolerance_percent = 100 }
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT"] == ["on"] && [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"] == ["100"]
    error_message = "Both evidence assistant settings must reach the API exactly as released."
  }
  assert {
    condition     = alltrue([for e in azapi_resource.app["api"].body.properties.template.containers[0].env : !can(e.secretRef) if contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)]) && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : !contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)])
    error_message = "The evidence assistant settings are plain values on the API only, never on the web."
  }
}
run "evidence_assistant_tolerance_zero" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = false, tolerance_percent = 0 }
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT"] == ["off"] && [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"] == ["0"]
    error_message = "Both evidence assistant settings must reach the API exactly as released."
  }
  assert {
    condition     = alltrue([for e in azapi_resource.app["api"].body.properties.template.containers[0].env : !can(e.secretRef) if contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)]) && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : !contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)])
    error_message = "The evidence assistant settings are plain values on the API only, never on the web."
  }
}
run "evidence_assistant_tolerance_shortest_form" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = true, tolerance_percent = 1.15 }
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT"] == ["on"] && [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"] == ["1.15"]
    error_message = "Both evidence assistant settings must reach the API exactly as released."
  }
  assert {
    condition     = alltrue([for e in azapi_resource.app["api"].body.properties.template.containers[0].env : !can(e.secretRef) if contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)]) && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : !contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)])
    error_message = "The evidence assistant settings are plain values on the API only, never on the web."
  }
}
run "evidence_assistant_tolerance_trailing_zero" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = true, tolerance_percent = 1.10 }
    }
  }
  assert {
    condition     = [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT"] == ["on"] && [for e in azapi_resource.app["api"].body.properties.template.containers[0].env : e.value if e.name == "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"] == ["1.1"]
    error_message = "Both evidence assistant settings must reach the API exactly as released."
  }
  assert {
    condition     = alltrue([for e in azapi_resource.app["api"].body.properties.template.containers[0].env : !can(e.secretRef) if contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)]) && alltrue([for e in azapi_resource.app["web"].body.properties.template.containers[0].env : !contains(["EVIDENCE_ASSISTANT", "EVIDENCE_ASSISTANT_TOLERANCE_PERCENT"], e.name)])
    error_message = "The evidence assistant settings are plain values on the API only, never on the web."
  }
}
run "evidence_assistant_over_precision_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = false, tolerance_percent = 1.255 }
    }
  }
  expect_failures = [var.release]
}
run "evidence_assistant_above_range_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = false, tolerance_percent = 100.5 }
    }
  }
  expect_failures = [var.release]
}
run "evidence_assistant_negative_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = false, tolerance_percent = -1 }
    }
  }
  expect_failures = [var.release]
}
run "evidence_assistant_switch_null_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      evidence_assistant             = { enabled = null, tolerance_percent = 1 }
    }
  }
  expect_failures = [var.release]
}

run "mail_host_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      mail = {
        host = "127.0.0.1", port = 587, secure = false, user = "synthetic-user",
        from = "sender@example.invalid", password_secret_version = "cccccccccccccccccccccccccccccccc"
      }
    }
  }
  expect_failures = [var.release]
}

run "mail_port_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      mail = {
        host = "smtp.example.invalid", port = 0, secure = false, user = "synthetic-user",
        from = "sender@example.invalid", password_secret_version = "cccccccccccccccccccccccccccccccc"
      }
    }
  }
  expect_failures = [var.release]
}

run "mail_user_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      mail = {
        host = "smtp.example.invalid", port = 587, secure = false, user = "",
        from = "sender@example.invalid", password_secret_version = "cccccccccccccccccccccccccccccccc"
      }
    }
  }
  expect_failures = [var.release]
}

run "mail_from_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      mail = {
        host = "smtp.example.invalid", port = 587, secure = false, user = "synthetic-user",
        from = "bad", password_secret_version = "cccccccccccccccccccccccccccccccc"
      }
    }
  }
  expect_failures = [var.release]
}

run "mail_version_refused" {
  command = plan
  variables {
    release = {
      source_sha                     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      release_id                     = "r001"
      supabase_project_ref           = "abcdefghijklmnopqrst"
      api_digest                     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      web_digest                     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      database_secret_version        = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      backend_secret_version         = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      storage_cleanup_hold           = false
      storage_sweep_interval_seconds = 300
      mail = {
        host = "smtp.example.invalid", port = 587, secure = false, user = "synthetic-user",
        from = "sender@example.invalid", password_secret_version = "latest"
      }
    }
  }
  expect_failures = [var.release]
}
run "sweden_subscription_cannot_create_legacy_application" {
  command = plan
  variables {
    foundation = merge(var.foundation, { subscription_id = "cb7efc2f-37a7-4672-b62c-93c207bcd33d" })
  }
  expect_failures = [var.foundation]
}
