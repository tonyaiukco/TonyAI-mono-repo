# Only the isolated owner runner supplies this file beside the temporary terraform directory.
# A checked-in root has no permit. Its QA plans do not depend on a production target.
locals {
  permit = try(jsondecode(file("${path.module}/../../production-permit.json")), {})
  # ACA applies these restrictions to both generated and custom host names.
  ingress_rules = [for index, address in try(local.permit.allowed_ips, []) : {
    name = "operator-${index}", action = "Allow", ipAddressRange = address
  } if try(local.permit.stage, "") != "open"]
}
