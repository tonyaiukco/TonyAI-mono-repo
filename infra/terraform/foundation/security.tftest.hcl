mock_provider "azapi" {
  mock_resource "azapi_resource" {
    defaults = {
      output = { properties = { principalId = "00000000-0000-0000-0000-000000000004", defaultDomain = "example.swedencentral.azurecontainerapps.io", loginServer = "tonyaistaging.azurecr.io" } }
    }
  }
}
variables {
  config = {
    subscription_id       = "00000000-0000-0000-0000-000000000001"
    tenant_id             = "00000000-0000-0000-0000-000000000002"
    environment           = "staging"
    resource_group        = "tonyai-staging"
    prefix                = "tonyai"
    registry_name         = "tonyaistaging"
    vault_name            = "tonyai-staging-kv"
    repository            = "owner/repo"
    release_sha           = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    owner_object_id       = "00000000-0000-0000-0000-000000000003"
    deployer_object_id    = "00000000-0000-0000-0000-000000000005"
    runtime_secrets_ready = true
    apps_ready            = true
  }
}
run "foundation_security_contract" {
  command = plan
  assert {
    condition     = length(azapi_resource.api_metric_alert) == 0
    error_message = "API alert resources require explicit named monitoring configuration."
  }
  assert {
    condition     = azapi_resource.registry.body.properties.adminUserEnabled == false && azapi_resource.registry.body.sku.name == "Basic"
    error_message = "ACR must use Basic with no admin keys."
  }
  assert {
    condition     = azapi_resource.environment.body.properties.appLogsConfiguration.destination == "azure-monitor" && !can(azapi_resource.environment.body.properties.appLogsConfiguration.logAnalyticsConfiguration) && azapi_resource.diagnostics.body.properties.workspaceId == azapi_resource.logs.id && azapi_resource.diagnostics.body.properties.logAnalyticsDestinationType == "Dedicated"
    error_message = "Logging must route by resource ID without any workspace keys."
  }
  assert {
    condition = try(
      length(azapi_resource.diagnostics.body.properties.logs) == 7 &&
      toset([for log in azapi_resource.diagnostics.body.properties.logs : log.category]) == toset([
        "ContainerAppConsoleLogs", "ContainerAppSystemLogs", "ContainerAppHTTPLogs",
        "AppEnvSpringAppConsoleLogs", "AppEnvSessionConsoleLogs",
        "AppEnvSessionPoolEventLogs", "AppEnvSessionLifeCycleLogs"
      ]) &&
      toset([for log in azapi_resource.diagnostics.body.properties.logs : log.category if log.enabled]) == toset(["ContainerAppConsoleLogs", "ContainerAppSystemLogs"]) &&
      alltrue([for log in azapi_resource.diagnostics.body.properties.logs :
        toset(keys(log)) == toset(["category", "categoryGroup", "enabled", "retentionPolicy"]) &&
        log.categoryGroup == null && jsonencode(log.retentionPolicy) == jsonencode({ days = 0, enabled = false })
    ]), false)
    error_message = "Match the seven ARM log categories and retention defaults; enable only Console and System."
  }
  assert {
    condition     = azapi_resource.vault.body.properties.enableRbacAuthorization && azapi_resource.vault.body.properties.enablePurgeProtection && azapi_resource.vault.body.properties.softDeleteRetentionInDays == 90
    error_message = "Vault RBAC and recovery controls are required."
  }
  assert {
    condition     = alltrue([for key, grant in azapi_resource.grant : !startswith(key, "app-") || can(regex("/Microsoft.App/containerApps/tonyai-staging-(api|web)$", grant.parent_id))]) && !contains(keys(azapi_resource.grant), "secret-direct-url")
    error_message = "App deployer scopes must stay on the two apps; direct-url must have no runtime grant; the owner credential never reaches workloads."
  }
  assert {
    condition = toset([for name, grant in azapi_resource.grant : "${name}|${grant.body.properties.principalId}|${grant.parent_id}|${grant.body.properties.roleDefinitionId}"]) == toset([
      "pull-api|00000000-0000-0000-0000-000000000004|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.ContainerRegistry/registries/tonyaistaging|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/7f951dda-4ed3-4680-a7ca-43fe172d538d",
      "pull-web|00000000-0000-0000-0000-000000000006|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.ContainerRegistry/registries/tonyaistaging|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/7f951dda-4ed3-4680-a7ca-43fe172d538d",
      "owner_secrets|00000000-0000-0000-0000-000000000003|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.KeyVault/vaults/tonyai-staging-kv|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/b86a8fe4-44ce-4948-aee5-eccb2c155cd7",
      "registry_push|00000000-0000-0000-0000-000000000005|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.ContainerRegistry/registries/tonyaistaging|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/8311e382-0749-4cb8-b61a-304f252e45ec",
      "environment_read|00000000-0000-0000-0000-000000000005|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.App/managedEnvironments/tonyai-staging-env|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/acdd72a7-3385-48ef-bd42-f606fba81ae7",
      "secret-database-url|00000000-0000-0000-0000-000000000004|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.KeyVault/vaults/tonyai-staging-kv/secrets/database-url|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/4633458b-17de-408a-b874-0445c86b69e6",
      "secret-supabase-service-role-key|00000000-0000-0000-0000-000000000004|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.KeyVault/vaults/tonyai-staging-kv/secrets/supabase-service-role-key|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/4633458b-17de-408a-b874-0445c86b69e6",
      "identity-api|00000000-0000-0000-0000-000000000005|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.ManagedIdentity/userAssignedIdentities/tonyai-staging-api|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/f1a07417-d97a-45cb-824c-7a7467783830",
      "app-api|00000000-0000-0000-0000-000000000005|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.App/containerApps/tonyai-staging-api|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/358470bc-b998-42bd-ab17-a7e34c199c0f",
      "identity-web|00000000-0000-0000-0000-000000000005|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.ManagedIdentity/userAssignedIdentities/tonyai-staging-web|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/f1a07417-d97a-45cb-824c-7a7467783830",
      "app-web|00000000-0000-0000-0000-000000000005|/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.App/containerApps/tonyai-staging-web|/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/358470bc-b998-42bd-ab17-a7e34c199c0f",
    ])
    error_message = "The complete grant set must preserve separate identities, API-only named secrets and exact deployer scopes."
  }
  assert {
    condition = alltrue([for grant in azapi_resource.grant : grant.body.properties.principalId == var.config.owner_object_id || !contains([
      "8e3af657-a8ff-443c-a75c-2fe8c4bcb635", "b24988ac-6180-42a0-ab88-20f7382dd24c",
      "18d7d88d-d35e-4fb1-a5c3-7773c20a72d9", "00482a5a-887f-4fb3-b363-3b7fe8e74483",
      "b86a8fe4-44ce-4948-aee5-eccb2c155cd7"
    ], basename(grant.body.properties.roleDefinitionId))])
    error_message = "Non-owner principals must never receive Owner, Contributor, UAA, Vault Administrator or Secrets Officer."
  }
  assert {
    condition     = length(azapi_resource.join_grant) == 1 && azapi_resource.join_grant[0].parent_id == azapi_resource.environment.id && azapi_resource.join_grant[0].body.properties.principalId == "00000000-0000-0000-0000-000000000005" && azapi_resource.join_grant[0].body.properties.roleDefinitionId == azapi_resource.join_role.id && jsonencode(azapi_resource.join_role.body.properties.permissions) == jsonencode([{ actions = ["Microsoft.App/managedEnvironments/join/action"], notActions = [], dataActions = [], notDataActions = [] }])
    error_message = "The additional custom grant permits only environment join for the deployer."
  }
}

override_resource {
  override_during = plan
  target          = azapi_resource.group
  values          = { output = { properties = { principalId = "00000000-0000-0000-0000-000000000004", defaultDomain = "example.swedencentral.azurecontainerapps.io", loginServer = "tonyaistaging.azurecr.io" } }, id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging" }
}

override_resource {
  override_during = plan
  target          = azapi_resource.registry
  values          = { output = { properties = { principalId = "00000000-0000-0000-0000-000000000004", defaultDomain = "example.swedencentral.azurecontainerapps.io", loginServer = "tonyaistaging.azurecr.io" } }, id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.ContainerRegistry/registries/tonyaistaging" }
}

override_resource {
  override_during = plan
  target          = azapi_resource.logs
  values          = { output = { properties = { principalId = "00000000-0000-0000-0000-000000000004", defaultDomain = "example.swedencentral.azurecontainerapps.io", loginServer = "tonyaistaging.azurecr.io" } }, id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.OperationalInsights/workspaces/tonyai-staging-logs" }
}

override_resource {
  override_during = plan
  target          = azapi_resource.environment
  values          = { output = { properties = { principalId = "00000000-0000-0000-0000-000000000004", defaultDomain = "example.swedencentral.azurecontainerapps.io", loginServer = "tonyaistaging.azurecr.io" } }, id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.App/managedEnvironments/tonyai-staging-env" }
}

override_resource {
  override_during = plan
  target          = azapi_resource.vault
  values          = { output = { properties = { principalId = "00000000-0000-0000-0000-000000000004", defaultDomain = "example.swedencentral.azurecontainerapps.io", loginServer = "tonyaistaging.azurecr.io" } }, id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.KeyVault/vaults/tonyai-staging-kv" }
}

override_resource {
  override_during = plan
  target          = azapi_resource.identity["api"]
  values          = { output = { properties = { principalId = "00000000-0000-0000-0000-000000000004", defaultDomain = "example.swedencentral.azurecontainerapps.io", loginServer = "tonyaistaging.azurecr.io" } }, id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.ManagedIdentity/userAssignedIdentities/tonyai-staging-api" }
}

override_resource {
  override_during = plan
  target          = azapi_resource.identity["web"]
  values          = { output = { properties = { principalId = "00000000-0000-0000-0000-000000000006", defaultDomain = "example.swedencentral.azurecontainerapps.io", loginServer = "tonyaistaging.azurecr.io" } }, id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.ManagedIdentity/userAssignedIdentities/tonyai-staging-web" }
}

override_resource {
  override_during = plan
  target          = azapi_resource.join_role
  values          = { output = { properties = { principalId = "00000000-0000-0000-0000-000000000004", defaultDomain = "example.swedencentral.azurecontainerapps.io", loginServer = "tonyaistaging.azurecr.io" } }, id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000099" }
}

run "scheduled_verification_operator_contract" {
  command = plan
  override_resource {
    target          = azapi_resource.operator["enabled"]
    override_during = plan
    values = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.Insights/actionGroups/tonyai-staging-operator"
    }
  }
  variables {
    config = {
      subscription_id       = "00000000-0000-0000-0000-000000000001"
      tenant_id             = "00000000-0000-0000-0000-000000000002"
      environment           = "staging"
      resource_group        = "tonyai-staging"
      prefix                = "tonyai"
      registry_name         = "tonyaistaging"
      vault_name            = "tonyai-staging-kv"
      repository            = "owner/repo"
      release_sha           = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      owner_object_id       = "00000000-0000-0000-0000-000000000003"
      deployer_object_id    = "00000000-0000-0000-0000-000000000005"
      runtime_secrets_ready = true
      apps_ready            = true
      monitoring = {
        operator_name           = "Test Operator", operator_email = "operator@example.invalid"
        api_digest              = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        supabase_project_ref    = "abcdefghijklmnopqrst"
        database_secret_version = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        backend_secret_version  = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      }
    }
  }
  assert {
    condition     = azapi_resource.storage_verify["enabled"].body.properties.configuration.scheduleTriggerConfig.cronExpression == "0 2 * * *" && azapi_resource.storage_verify["enabled"].body.properties.configuration.replicaRetryLimit == 0 && azapi_resource.storage_verify["enabled"].body.properties.template.containers[0].command[1] == "dist/health-storage-verify.cli.js"
    error_message = "Daily read-only verification must use the bounded private-output wrapper."
  }
  assert {
    condition     = azapi_resource.operator["enabled"].body.properties.emailReceivers[0].emailAddress == "operator@example.invalid" && azapi_resource.storage_verify_alert["enabled"].body.properties.enabled && strcontains(azapi_resource.storage_verify_alert["enabled"].body.properties.criteria.allOf[0].query, "completed == 0 or failures > 0")
    error_message = "Verification failures and missing results must alert the named operator."
  }
  assert {
    condition     = toset([for secret in azapi_resource.storage_verify["enabled"].body.properties.configuration.secrets : secret.name]) == toset(["database-url", "supabase-service-role-key"]) && !contains([for item in azapi_resource.storage_verify["enabled"].body.properties.template.containers[0].env : item.name], "DIRECT_URL") && { for item in azapi_resource.storage_verify["enabled"].body.properties.template.containers[0].env : item.name => try(item.secretRef, "") }["DATABASE_URL"] == "database-url"
    error_message = "Storage verification must receive only the runtime database credential, never the owner."
  }
  assert {
    condition     = alltrue([for secret in azapi_resource.storage_verify["enabled"].body.properties.configuration.secrets : !can(secret.value) && strcontains(secret.keyVaultUrl, "/secrets/")])
    error_message = "Job secrets must be exact Key Vault references, never values."
  }
  assert {
    condition = length(azapi_resource.api_metric_alert) == 2 && alltrue([
      for alert in azapi_resource.api_metric_alert :
      alert.body.properties.enabled && alert.body.properties.severity == 1 &&
      alert.body.properties.evaluationFrequency == "PT1M" && alert.body.properties.windowSize == "PT5M" &&
      alert.body.properties.scopes == ["${azapi_resource.group.id}/providers/Microsoft.App/containerApps/tonyai-staging-api"] &&
      alert.body.properties.actions[0].actionGroupId == azapi_resource.operator["enabled"].id &&
      alert.body.properties.criteria.allOf[0].threshold == 0 &&
      alert.body.properties.criteria.allOf[0].skipMetricValidation == false
    ])
    error_message = "Both API metric alerts must be enabled, exact-app scoped, validated and routed to the named operator."
  }
  assert {
    condition = (
      azapi_resource.api_metric_alert["http_5xx"].body.properties.criteria.allOf[0].metricName == "Requests" &&
      azapi_resource.api_metric_alert["http_5xx"].body.properties.criteria.allOf[0].timeAggregation == "Total" &&
      jsonencode(azapi_resource.api_metric_alert["http_5xx"].body.properties.criteria.allOf[0].dimensions) == jsonencode([{ name = "statusCodeCategory", operator = "Include", values = ["5xx"] }]) &&
      azapi_resource.api_metric_alert["restarts"].body.properties.criteria.allOf[0].metricName == "RestartCount" &&
      azapi_resource.api_metric_alert["restarts"].body.properties.criteria.allOf[0].timeAggregation == "Maximum" &&
      length(azapi_resource.api_metric_alert["restarts"].body.properties.criteria.allOf[0].dimensions) == 0
    )
    error_message = "5xx must filter the native Requests metric; restart alert must observe nonzero RestartCount, not a fabricated event log."
  }
}

run "smtp_grant_only_after_owner_provisioning" {
  command = plan
  variables {
    config = {
      subscription_id       = "00000000-0000-0000-0000-000000000001"
      tenant_id             = "00000000-0000-0000-0000-000000000002"
      environment           = "staging"
      resource_group        = "tonyai-staging"
      prefix                = "tonyai"
      registry_name         = "tonyaistaging"
      vault_name            = "tonyai-staging-kv"
      repository            = "owner/repo"
      release_sha           = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      owner_object_id       = "00000000-0000-0000-0000-000000000003"
      deployer_object_id    = "00000000-0000-0000-0000-000000000005"
      runtime_secrets_ready = true
      smtp_secret_ready     = true
      apps_ready            = true
    }
  }
  assert {
    condition     = length(azapi_resource.grant) == 12 && !contains(keys(azapi_resource.grant), "secret-registration-code") && azapi_resource.grant["secret-smtp-password"].parent_id == "${azapi_resource.vault.id}/secrets/smtp-password" && azapi_resource.grant["secret-smtp-password"].body.properties.principalId == "00000000-0000-0000-0000-000000000004" && endswith(azapi_resource.grant["secret-smtp-password"].body.properties.roleDefinitionId, "/4633458b-17de-408a-b874-0445c86b69e6")
    error_message = "SMTP permission must be exactly one named secret for API Secrets User only."
  }
}
run "registration_grant_only_after_owner_provisioning" {
  command = plan
  variables {
    config = {
      subscription_id           = "00000000-0000-0000-0000-000000000001"
      tenant_id                 = "00000000-0000-0000-0000-000000000002"
      environment               = "staging"
      resource_group            = "tonyai-staging"
      prefix                    = "tonyai"
      registry_name             = "tonyaistaging"
      vault_name                = "tonyai-staging-kv"
      repository                = "owner/repo"
      release_sha               = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      owner_object_id           = "00000000-0000-0000-0000-000000000003"
      deployer_object_id        = "00000000-0000-0000-0000-000000000005"
      runtime_secrets_ready     = true
      smtp_secret_ready         = true
      registration_secret_ready = true
      apps_ready                = true
    }
  }
  assert {
    condition     = length(azapi_resource.grant) == 13 && azapi_resource.grant["secret-registration-code"].parent_id == "${azapi_resource.vault.id}/secrets/registration-code" && azapi_resource.grant["secret-registration-code"].body.properties.principalId == "00000000-0000-0000-0000-000000000004" && endswith(azapi_resource.grant["secret-registration-code"].body.properties.roleDefinitionId, "/4633458b-17de-408a-b874-0445c86b69e6")
    error_message = "Registration code permission must be exactly one named secret for API Secrets User only."
  }
}
run "sweden_subscription_cannot_create_legacy_foundation" {
  command = plan
  variables {
    config = merge(var.config, { subscription_id = "cb7efc2f-37a7-4672-b62c-93c207bcd33d" })
  }
  expect_failures = [var.config]
}
run "acs_email_security_contract" {
  command = plan
  variables {
    config = merge(var.config, { email = {
      client_id    = "00000000-0000-0000-0000-000000000010"
      principal_id = "00000000-0000-0000-0000-000000000011"
      tenant_id    = "00000000-0000-0000-0000-000000000002"
    } })
  }
  override_resource {
    override_during = plan
    target          = azapi_resource.communication["enabled"]
    values          = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.Communication/communicationServices/tonyai-staging-communication" }
  }
  override_resource {
    override_during = plan
    target          = azapi_resource.email_domain["enabled"]
    values          = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.Communication/emailServices/tonyai-staging-email/domains/AzureManagedDomain", output = { properties = { mailFromSenderDomain = "synthetic.azurecomm.net" } } }
  }
  override_resource {
    override_during = plan
    target          = azapi_resource.smtp_role["enabled"]
    values          = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000012" }
  }
  assert {
    condition     = azapi_resource.email["enabled"].location == "global" && azapi_resource.communication["enabled"].location == "global" && azapi_resource.email["enabled"].body.properties.dataLocation == "Europe" && azapi_resource.communication["enabled"].body.properties.dataLocation == "Europe"
    error_message = "ACS is global with European data residency."
  }
  assert {
    condition     = azapi_resource.email_domain["enabled"].body.properties.domainManagement == "AzureManaged" && azapi_resource.email_domain["enabled"].body.properties.userEngagementTracking == "Disabled" && length(azapi_resource.email_custom_domain) == 0 && azapi_resource.communication["enabled"].body.properties.linkedDomains == [azapi_resource.email_domain["enabled"].id]
    error_message = "Start with only the managed domain, without tracking."
  }
  assert {
    condition     = azapi_resource.smtp_grant["enabled"].parent_id == azapi_resource.communication["enabled"].id && azapi_resource.smtp_grant["enabled"].body.properties.principalId == "00000000-0000-0000-0000-000000000011" && azapi_resource.smtp_grant["enabled"].body.properties.principalType == "ServicePrincipal" && azapi_resource.smtp_grant["enabled"].body.properties.roleDefinitionId == "/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/bced5d70-36b2-5080-a19c-a9631e8dd0fc" && azapi_resource.smtp_role["enabled"].body.properties.assignableScopes == [azapi_resource.communication["enabled"].id]
    error_message = "Only the SMTP principal gets the role, only on the hosted Communication resource."
  }
  assert {
    condition     = azapi_resource.smtp_role["enabled"].name == "bced5d70-36b2-5080-a19c-a9631e8dd0fc" && azapi_resource.smtp_role["enabled"].parent_id == azapi_resource.group.id && azapi_resource.smtp_grant["enabled"].name == uuidv5("url", "${local.group_id}/smtp-send/00000000-0000-0000-0000-000000000011")
    error_message = "Canonicalizing the reference must preserve the role UUID, creation scope and assignment identity."
  }
  assert {
    condition     = jsonencode(azapi_resource.smtp_role["enabled"].body.properties.permissions) == jsonencode([{ actions = ["Microsoft.Communication/CommunicationServices/Read", "Microsoft.Communication/CommunicationServices/Write", "Microsoft.Communication/EmailServices/write"], notActions = [], dataActions = [], notDataActions = [] }])
    error_message = "SMTP must have only the three documented actions, no wildcard or data-plane grants."
  }
  assert {
    condition     = azapi_resource.smtp_username["enabled"].body.properties.entraApplicationId == "00000000-0000-0000-0000-000000000010" && azapi_resource.smtp_username["enabled"].body.properties.tenantId == var.config.tenant_id && toset(keys(azapi_resource.smtp_username["enabled"].body.properties)) == toset(["entraApplicationId", "tenantId", "username"]) && output.email_contract.enabled.username == "tonyai-staging-smtp" && output.email_contract.enabled.sender == "DoNotReply@synthetic.azurecomm.net" && output.email_contract.enabled.host == "smtp.azurecomm.net" && output.email_contract.enabled.port == 587 && !output.email_contract.enabled.secure
    error_message = "Publish public STARTTLS SMTP settings and sender; never a credential."
  }
  assert {
    condition     = azapi_resource.smtp_username["enabled"].name == "tonyai-staging-smtp-user" && azapi_resource.smtp_username["enabled"].name != azapi_resource.smtp_username["enabled"].body.properties.username && output.email_contract.enabled.username == azapi_resource.smtp_username["enabled"].body.properties.username
    error_message = "The ARM child name must differ from the SMTP login; the public contract publishes the login."
  }
}
run "acs_custom_domain_waits_for_verification" {
  command = plan
  variables {
    config = merge(var.config, { email = {
      client_id     = "00000000-0000-0000-0000-000000000010"
      principal_id  = "00000000-0000-0000-0000-000000000011"
      tenant_id     = "00000000-0000-0000-0000-000000000002"
      custom_domain = "mail.example.invalid"
    } })
  }
  assert {
    condition     = length(azapi_resource.email_custom_domain) == 1 && azapi_resource.email_custom_domain["enabled"].body.properties.domainManagement == "CustomerManaged" && length(azapi_resource.communication["enabled"].body.properties.linkedDomains) == 1
    error_message = "An unverified custom domain must not be linked."
  }
}
run "acs_rejects_foreign_tenant" {
  command = plan
  variables {
    config = merge(var.config, { email = {
      client_id    = "00000000-0000-0000-0000-000000000010"
      principal_id = "00000000-0000-0000-0000-000000000011"
      tenant_id    = "00000000-0000-0000-0000-000000000099"
    } })
  }
  expect_failures = [var.config]
}
run "acs_rejects_owner_as_smtp_principal" {
  command = plan
  variables {
    config = merge(var.config, { email = {
      client_id    = "00000000-0000-0000-0000-000000000010"
      principal_id = var.config.owner_object_id
      tenant_id    = var.config.tenant_id
    } })
  }
  expect_failures = [var.config]
}
run "acs_verified_custom_domain" {
  command = plan
  variables {
    config = merge(var.config, { email = {
      client_id              = "00000000-0000-0000-0000-000000000010"
      principal_id           = "00000000-0000-0000-0000-000000000011"
      tenant_id              = "00000000-0000-0000-0000-000000000002"
      custom_domain          = "mail.example.invalid"
      custom_domain_verified = true
    } })
  }
  override_resource {
    target          = azapi_resource.email_custom_domain["enabled"]
    override_during = plan
    values = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/tonyai-staging/providers/Microsoft.Communication/emailServices/tonyai-staging-email/domains/mail.example.invalid"
      output = { properties = {
        mailFromSenderDomain = "mail.example.invalid"
        verificationRecords  = {}
      } }
    }
  }
  assert {
    condition     = length(azapi_resource.communication["enabled"].body.properties.linkedDomains) == 2 && output.email_contract.enabled.sender == "DoNotReply@mail.example.invalid"
    error_message = "Verified custom domain must be linked and become sender."
  }
}

run "owner_bootstrap_grants" {
  command = plan
  variables {
    config = merge(var.config, {
      deployer_object_id    = ""
      apps_ready            = false
      runtime_secrets_ready = false
    })
  }
  assert {
    condition = (
      length(azapi_resource.join_grant) == 0 &&
      toset(keys(azapi_resource.grant)) == toset(["owner_secrets", "pull-api", "pull-web"]) &&
      azapi_resource.grant["owner_secrets"].body.properties.principalId == var.config.owner_object_id &&
      azapi_resource.grant["owner_secrets"].parent_id == azapi_resource.vault.id &&
      alltrue([for kind in ["api", "web"] :
        azapi_resource.grant["pull-${kind}"].parent_id == azapi_resource.registry.id &&
        azapi_resource.grant["pull-${kind}"].body.properties.principalId == azapi_resource.identity[kind].output.properties.principalId &&
        basename(azapi_resource.grant["pull-${kind}"].body.properties.roleDefinitionId) == "7f951dda-4ed3-4680-a7ca-43fe172d538d"
      ])
    )
    error_message = "Only the owner and the two environment-specific image pull identities may receive initial access."
  }
}
