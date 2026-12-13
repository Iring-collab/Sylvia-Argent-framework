import tempfile
import unittest
from pathlib import Path
from argent.aegis.core.policy_runtime import HostAttestation, POLICY_VERSION, decide_release
from argent.polaris.core.governance_paths import governance_path
from argent.atlas.core.authority_paths import atlas_layout, MODULE
from argent.weave.core.change_scope import scope
from argent.lantern.core.hybrid_rrf import fuse_cross_provider_rrf
from argent.morph.core.engine import initialize_state, TendencyState
from argent.morph.core.legacy_guard import (
    QuarantinedProjectionError, assert_not_legacy_snapshot,
    LEGACY_REVISION, LEGACY_TRAITS,
)


class PublicCoreTests(unittest.TestCase):
    def test_privacy_defaults_deny(self):
        self.assertFalse(decide_release("protected", HostAttestation()).allowed)
        public = HostAttestation(policy_version=POLICY_VERSION, policy_source_verified=True, private_context_exposed=False)
        self.assertTrue(decide_release("public", public).allowed)
        self.assertFalse(decide_release("protected", public).allowed)

    def test_governance_local_path_and_retired_boot_card(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            target = root / "argent/polaris/assets/persona/Persona_v1.0.md"
            target.parent.mkdir(parents=True)
            target.write_text("synthetic persona", encoding="utf-8")
            self.assertEqual(governance_path(root, "persona/Persona_v1.0.md"), target)
            with self.assertRaises(ValueError):
                governance_path(root, "persona/Boot_Card.md")

    def test_authority_marker_and_ten_module_weave_scope(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            marker = root / "argent/atlas/core/authority-layout.json"
            marker.parent.mkdir(parents=True)
            marker.write_text('{"schema_version":1,"layout":"argent"}', encoding="utf-8")
            self.assertEqual(atlas_layout(root), MODULE)
        self.assertEqual(scope("argent/volition/core/state.mjs"), "sync_runtime")

    def test_lantern_rrf_fusion_and_supersession(self):
        fused = fuse_cross_provider_rrf(
            {
                "events": [
                    {"reference": "events:e1", "record_id": "e1", "score": 0.9},
                    {"reference": "events:e2", "record_id": "e2", "score": 0.8},
                ]
            },
            query="project schedule",
            supersede_rules=[{"old_ref": "events:e1", "new_ref": "events:e2"}],
        )
        refs = [r["reference"] for r in fused["results"]]
        self.assertEqual(refs[0], "events:e2")

    def test_tendency_empty_and_quarantine(self):
        state = initialize_state([("curiosity", "reasoning", "Check evidence", "Never override facts")])
        self.assertEqual(state.tendencies["curiosity"].state, 0.0)
        legacy = {"schema_version": "0.1.0", "algorithm_version": "0.1.0",
                  "revision": LEGACY_REVISION,
                  "tendencies": {f"legacy_{i}": {} for i in range(LEGACY_TRAITS)}}
        with self.assertRaises(QuarantinedProjectionError):
            assert_not_legacy_snapshot(legacy)


if __name__ == "__main__":
    unittest.main()
