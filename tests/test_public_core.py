import tempfile
import unittest
from pathlib import Path
from argent.aegis.core.policy_runtime import HostAttestation, POLICY_VERSION, decide_release
from argent.polaris.core.governance_paths import governance_path
from argent.atlas.core.authority_paths import atlas_layout, MODULE
from argent.lantern.core.rank_fusion import fuse_rankings
from argent.morph.core.engine import initialize_state, TendencyState
from argent.morph.core.legacy_guard import QuarantinedProjectionError

class PublicCoreTests(unittest.TestCase):
    def test_privacy_defaults_deny(self):
        self.assertFalse(decide_release("protected", HostAttestation()).allowed)
        public = HostAttestation(policy_version=POLICY_VERSION, policy_source_verified=True, private_context_exposed=False)
        self.assertTrue(decide_release("public", public).allowed)
        self.assertFalse(decide_release("protected", public).allowed)

    def test_governance_local_path(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            target = root / "argent/polaris/assets/persona/Persona_v1.0.md"
            target.parent.mkdir(parents=True)
            target.write_text("synthetic persona", encoding="utf-8")
            self.assertEqual(governance_path(root, "persona/Persona_v1.0.md"), target)

    def test_authority_marker(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            marker = root / "argent/atlas/core/authority-layout.json"
            marker.parent.mkdir(parents=True)
            marker.write_text('{"schema_version":1,"layout":"argent"}', encoding="utf-8")
            self.assertEqual(atlas_layout(root), MODULE)

    def test_rank_fusion_only_verified_sources(self):
        idx = {"source_records":{"fixture":{}}, "active":[{"record_ids":["fixture"]}]}
        result = fuse_rankings(idx, {"lexical_v1":[{"record_ids":["fixture"]},{"record_ids":["unknown"]}]})
        self.assertEqual(result["candidates"][0]["record_ids"], ["fixture"])
        self.assertIn("unknown", result["unverifiable_source_ids"])

    def test_tendency_empty_and_quarantine(self):
        state = initialize_state([("curiosity","reasoning","Check evidence","Never override facts")])
        self.assertEqual(state.tendencies["curiosity"].state, 0.0)
        raw = state.to_dict()
        raw["quarantined"] = True
        with self.assertRaises(QuarantinedProjectionError):
            TendencyState.from_dict(raw)

if __name__ == "__main__":
    unittest.main()
