"""Independent checks for existing API restrictions."""

import unittest
from pathlib import Path


class LegacyHold(unittest.TestCase):
    def test_api_hold_contract_without_node_dependencies(self):
        # Infrastructure CI runs before installing JavaScript dependencies.
        # Vitest exercises the same three behavioral changes in the API job.
        users = Path(__file__).resolve().parents[2] / 'apps/api/src/users'
        admin = (users / 'auth-admin.service.ts').read_text()
        delivery = (users / 'invitation-delivery.service.ts').read_text()
        self.assertIn('error || data.user?.id !== profileId', admin, 'provider identity binding missing')
        self.assertIn('return instant === Date.parse(AUTH_HOLD)', admin, 'ordinary ban confused with HOLD')
        before = delivery.split('const attemptAt = new Date()')[0]
        self.assertIn(
            "if (await this.authAdmin.isHeld(profileId)) return { delivered: false, skipped: 'held' }",
            before,
            'delivery can overwrite HOLD',
        )
        self.assertIn(
            "return { delivered: false, step: 'auth', code: 'auth_unavailable' }",
            before,
            'provider failure writes to generation',
        )
