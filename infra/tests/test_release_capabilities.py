"""The closed list of release capabilities: one list in three places, and what reaches the live API."""
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from pooler import SafeFailure
from release_capabilities import (CAPABILITY_MARKERS, capabilities_environment, live_capabilities,
                                  validate_capabilities, verify_capabilities_environment)

ROOT = Path(__file__).resolve().parents[2]
ON = {'enabled_capabilities': ['natural_gas_v31']}
LIVE = {'name': 'ENABLED_CAPABILITIES', 'value': 'natural_gas_v31'}


class ReleaseCapabilities(unittest.TestCase):
    def test_the_api_and_terraform_hold_the_same_closed_list(self):
        api = (ROOT / 'apps/api/src/common/release-capabilities.ts').read_text()
        plan = (ROOT / 'infra/terraform/application/variables.tf').read_text()
        lists = (re.search(r'RELEASE_CAPABILITIES = \[(.*?)\] as const', api, re.S)[1],
                 re.search(r'enabled_capabilities : contains\(\[(.*?)\], name\)', plan)[1])
        for text in lists:
            self.assertEqual(re.findall(r'[\'"]([a-z0-9_]+)[\'"]', text), list(CAPABILITY_MARKERS))

    def test_this_source_holds_every_marker(self):
        for marker in CAPABILITY_MARKERS.values():
            self.assertTrue((ROOT / marker).is_file(), marker)

    def test_only_known_names_each_once(self):
        self.assertIsNone(validate_capabilities({}))
        self.assertEqual(capabilities_environment({}), {})
        self.assertEqual(capabilities_environment(ON), {'ENABLED_CAPABILITIES': {'value': 'natural_gas_v31'}})
        for bad in (None, [], 'natural_gas_v31', ['scope3'], ['natural_gas_v31'] * 2, [['natural_gas_v31']], {'natural_gas_v31': 1}):
            with self.subTest(bad=bad), self.assertRaises(SafeFailure):
                validate_capabilities({'enabled_capabilities': bad})

    def test_readback_holds_the_api_to_the_release_and_the_web_to_none(self):
        verify_capabilities_environment([LIVE], ON, 'api')
        verify_capabilities_environment([], ON, 'web')
        verify_capabilities_environment([], {}, 'api')
        for items, release, kind in (([], ON, 'api'), ([LIVE], {}, 'api'), ([LIVE], ON, 'web'), ([LIVE, LIVE], ON, 'api'),
                                     ([{**LIVE, 'value': ''}], ON, 'api'), ([{**LIVE, 'secretRef': 'x'}], ON, 'api')):
            with self.subTest(items=items, kind=kind), self.assertRaises(SafeFailure):
                verify_capabilities_environment(items, release, kind)

    def test_live_form(self):
        self.assertIsNone(live_capabilities({}))
        self.assertIsNone(live_capabilities({'ENABLED_CAPABILITIES': {**LIVE, 'value': ''}}))
        self.assertEqual(live_capabilities({'ENABLED_CAPABILITIES': LIVE}), ['natural_gas_v31'])


if __name__ == '__main__':
    unittest.main()
