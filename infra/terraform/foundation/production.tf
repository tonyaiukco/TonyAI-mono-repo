# The bootstrap path remains closed to grants and endpoint changes without an owner permit.
locals {
  permit = try(jsondecode(file("${path.module}/../../production-permit.json")), {})
}
