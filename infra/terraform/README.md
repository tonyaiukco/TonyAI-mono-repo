# State security and provider read review

Pin: Terraform 1.13.3 / Azure AzAPI 2.6.1. This is a review of configuration and
provider source, not evidence from a live state. Re-review before any version or
resource-type change. Marking a value `sensitive` only redacts display; it does
not remove it from state.

The roots intentionally do not use AzureRM resource/data sources. In
particular, [AzureRM workspace read](https://github.com/hashicorp/terraform-provider-azurerm/blob/v4.46.0/internal/services/loganalytics/log_analytics_workspace_resource.go)
retrieves workspace shared keys. No `azurerm_log_analytics_workspace`, storage
account key reads, ACR admin reads, Key Vault secret resource/data source,
Supabase provider, `external` data source or provisioner is permitted.

[AzAPI 2.6.1 resource implementation](https://github.com/Azure/terraform-provider-azapi/blob/v2.6.1/internal/services/azapi_resource.go)
uses the declared ARM resource GET for refresh/create readback, not key-list
actions. `Read` merges configured fields with the response and separately builds exported
output. Remote list entries can be appended during refresh; the field-selection
mechanism is not a sanitizer for arbitrary out-of-band drift. This is why the
declared GET surfaces themselves must be nonsecret and inline secrets are forbidden. Every resource declares explicit `response_export_values`;
`disable_default_output = true` disables implicit read-only exports. Only public
registry hostname, environment domain, identity principal IDs and app FQDN/ready
revision are exported. Do not enable wildcard exports or move AzureRM state into
these resources: the provider's state-move path can flatten the entire body.

| ARM surface | Secret-bearing action avoided |
|---|---|
| Log Analytics workspace GET | No `sharedKeys` or `listKeys`; diagnostics routes by workspace ID |
| Managed environment GET | `appLogsConfiguration.destination = azure-monitor`; no shared key in body |
| Registry GET | Admin disabled; no `listCredentials` |
| Vault ARM GET | Metadata only; no `/secrets` data-plane calls from Terraform |
| Container Apps GET | Reference metadata only; no `listSecrets`; all configured secrets use versioned `keyVaultUrl`, never `value` |
| Identity/RBAC/group/diagnostic GET | IDs, tags and permissions only |

The owner must confirm these assumptions on the first real plan/apply and verify
state locally without uploading raw state or running secret-revealing CLI commands.
If an out-of-band inline secret ever existed, stop; don't import or refresh it
blindly. Review sanitization and rotate any leaked credential before proceeding.

[Azure Monitor log routing](https://learn.microsoft.com/en-us/azure/container-apps/log-options)
replaces Bicep's Log Analytics shared-key path. Diagnostics target workspace ID and
resource-specific `ContainerAppConsoleLogs` / `ContainerAppSystemLogs` tables.
There is no Application Insights duplication: no SDK sends application telemetry. The one exception (LP2-04, owner decision 2026-11-09) is a workspace-based component, with local auth off, for standard availability tests (`availability.tf`). QA has one API readiness check. Production enables API health and web login checks only at the separately approved post-open availability stage. Results land in the corresponding environment workspace.

The [Azure Blob backend](https://developer.hashicorp.com/terraform/language/backend/azurerm)
uses `use_azuread_auth=true`, Blob leases for concurrent-write locking, no access
key/SAS. Bootstrap disables shared keys/public blobs, denies nonallowlisted IPs,
enables HTTPS/TLS 1.2, blob versioning, 30-day blob/container deletion recovery,
and a CanNotDelete management lock. State still contains sensitive infrastructure
metadata: restrict access and review inherited roles. Blob version history is
not an application database backup.

Owner state recovery: identify the affected blob (`foundation/staging.tfstate`
or `application/staging.tfstate`), stop writers, preserve current version metadata,
restore a reviewed prior blob version through Entra-authenticated Storage Explorer,
and inspect `terraform plan` before any apply. A prior state does not roll back
cloud resources. Never force-unlock an active lease; verify the lock ID and dead
writer, then use `terraform force-unlock <lock-id>` only after owner review. Never
turn off locking or remove the recovery lock merely to clear an error.

## Who owns production's application settings

The application root created production's two apps and stays the contract: QA is applied
from it, and `infra/tests/test_production_settings.py` keeps the names and fixed values of
production's settings equal to it. It no longer owns production's live values. Those come
from `infra/config/production-settings.json` and only the approved workflow applies them
([runbook 17](../runbooks/17-production-deploy.md#change-a-setting),
[D-20261225-04](../../docs/decisions/log/2026-12.md#d-20261225-04)). Production's application
state still names the last terminal release: never plan or apply that root against
production. The foundation root keeps owning the vault, registry, identities, monitoring,
mail and certificates.

A change to an environment variable, secret, replica count or size in the application
module also needs a change in `infra/scripts/production_settings.py`; the test fails until
both agree.

## Changing production's foundation

**No ordinary command does this today.** `terraform_run.py` accepts only the initial creates for
production, and the owner's release command (`production_release.py`) recorded its foundation stages
once and refuses to repeat them. A change to production's vault, registry, identities, monitoring,
mail or certificates therefore needs a reviewed procedure first. Never create a permit file by hand
or weaken the check to get a plan through.

## The stages of the first release

**Completed.** Production was built in these stages by the owner's release command
([runbook 14](../runbooks/14-production-release.md)). They describe a new production environment,
not today's. The application stages must not run against today's production.

The owner release command uses the same Terraform roots and independent
production backend as bootstrap. It snapshots the reviewed source files,
nonsecret inputs and per-stage permit in a private temporary module. Never
create permit files in a checkout. The normal QA runner does not generate a
permit. The original production bootstrap apply accepts initial creates and
unchanged bootstrap resources only. It cannot undo release grants.

Follow the release runbook for the owner, candidate and evidence checks.
Keep `deployer_object_id` empty, `apps_ready` false and registration absent.
In release stages set `config.release_sha` to the approved application SHA.
Keep the separately reviewed infrastructure SHA in the owner review.
Revalidate inherited access, resource IDs, state and the exact candidate
before every stage. Inspect each saved plan. Init, plan and apply require
separate approvals, including cost approval before apply. Stop on an unknown
diff, incomplete plan, import, move, deletion or replacement. At `runtime`,
the sole permitted drift is the production environment's `container-logs`
diagnostic setting reporting `location` from explicit null to `swedencentral`.
The plan must leave that setting unchanged. At other stages, drift stops
the operation except for a change exclusively to the named production app's
`output.properties.latestReadyRevisionName` or the production managed
certificate's `output.properties.validationToken`. A token change requires
a fresh authoritative `_dnsauth` TXT lookup. A retry requires fresh approval
and a new plan. Before `open` the production API has a minimum of zero
replicas. Opening restores a minimum of one. Keep QA at one throughout.
The shared runner refuses stray production permits and release inputs in
the source tree. Preserve unexpected files for private owner review.

| Stage | Root | Expected changes and required checks |
|---|---|---|
| `runtime` | foundation | Update only the release SHA tag if necessary. Set `runtime_secrets_ready` and add API identity access to the two individual secrets `database-url` and `supabase-service-role-key`. No apps or owner URL grants. |
| `restricted` | application | Create the digest-pinned app pair without custom hosts or mail. Keep `storage_cleanup_hold` true. Test denial from an unlisted address on both generated endpoints. |
| `mail` | foundation | Add a separate Entra SMTP identity configuration and an isolated sender subdomain to `email`. Keep `custom_domain_verified` and `smtp_secret_ready` false. Check Europe's ACS resources and the communication-service-scoped role. Obtain DNS approval separately. |
| `bind` | application | After approved ownership records, set `public_hosts` to `app.tonyai.io` and `api.tonyai.io`, with `bound` false. Confirm both bindings are Disabled and restricted. |
| `certificates` | foundation | After independent domain verification and vault provisioning, set `email.custom_domain_verified`, `smtp_secret_ready` and `public_hosts.certificates` true. Expect the verified domain link, optional custom sender, API-only SMTP secret grant and two managed certificates using TXT validation. Publish the approved `dns_contract.hosts[kind].dnsauth` records under `_dnsauth`. QA retains CNAME validation. Stop unless both certificates succeed. |
| `tls` | application | Set `bound` true. Verify SNI on both hosts and an approved `release.mail` with host `smtp.azurecomm.net`, port 587, `secure` false for STARTTLS, user `tonyaiprod-production-smtp`, verified `from` mailbox and exact `password_secret_version`. Require a fresh revision suffix for any template change. Keep IP restrictions and cleanup hold. |
| `monitored` | foundation | Set `public_hosts.monitored` true and `availability_tests` false. Supply `monitoring` with the operator name and email, API digest, production project ref and both runtime secret versions. Inspect the scheduled storage job, action group, metric and log alerts and operator probes from the approved IP. Verify actual delivery and costs. |
| `open` | application | Only after separate customer-access authorization and complete evidence. Inspect removal of ingress restrictions and the approved cleanup setting. Verify generated and custom host behavior. Keep transferred accounts held. |
| `availability` | foundation | After `open`, enable only `availability_tests`. Check both hosts from three locations at 900 seconds, SSL and routed alerts before any activation. |

Use a single approved public IPv4 `operator_cidr` ending in `/32`. The
optional `monitor_cidrs` list accepts additional independently verified
public IPv4 `/32` addresses only during `bind` and `tls`. ACA ingress rules
affect **all paths** on generated and custom hosts. Treat each listed
address as a trusted tester and obtain explicit approval. Remove temporary
certificate validation addresses after issuance. Do not widen access for
unverifiable issuer or monitor ranges. If certificate issuance, renewal
or monitoring needs broader access, keep the release closed and obtain a
reviewed alternative. These rules do not protect direct Supabase access.
Verify that separately before importing any identities or data.
