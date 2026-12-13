"""MORPH B3 isolated deterministic pure-core regressions; synthetic events only."""
import unittest
from argent.morph.core import engine as morph
from argent.morph.core.legacy_guard import QuarantinedProjectionError


class Verifier:
    def verify(self, event_id, event_revision):
        return event_id.startswith("synthetic-") and event_revision == "1"


def signal(*, kind="supporting", source="verified_outcome",
           event="synthetic-one", group="synthetic-source-a", verified=True):
    return morph.VerifiedSignal(
        event_id=event, event_revision="1", domain="reasoning",
        tendency_id="evidence_sensitivity", signal=0.6,
        confidence=1.0, reliability=1.0, novelty=1.0, relevance=1.0,
        outcome_validation=1.0, evidence_kind=kind, source_kind=source,
        source_group=group, relation="independent", verified=verified,
        occurred_at="2026-11-20T00:00:00+00:00",
        recorded_at="2026-11-21T00:00:00+00:00")


class MorphPureEngineTests(unittest.TestCase):
    def state(self):
        return morph.initialize_state([(
            "evidence_sensitivity", "reasoning", "Respond to verified evidence",
            "The projection does not override source quality or the formal persona.")])

    def test_only_verified_immutable_evidence_updates(self):
        state = self.state()
        state, outcome = morph.apply_signal(state, signal(), Verifier())
        self.assertEqual(outcome["status"], "updated")
        self.assertEqual(state.revision, 1)
        self.assertTrue(state.tendencies["evidence_sensitivity"].support)
        state2, repeat = morph.apply_signal(state, signal(), Verifier())
        self.assertEqual(repeat["status"], "duplicate_noop")
        self.assertEqual(state2.revision, 1)
        for invalid in (signal(source="user_preference"),
                        signal(source="user_advice"),
                        signal(verified=False)):
            with self.subTest(source=invalid.source_kind):
                with self.assertRaises(morph.TendencyError):
                    morph.apply_signal(self.state(), invalid, Verifier())

    def test_rebuild_is_deterministic_and_does_not_mutate_original(self):
        seed = self.state()
        batch = [signal(), signal(event="synthetic-two",
                                 group="synthetic-source-b", kind="counter")]
        x = morph.rebuild(seed, batch, Verifier())
        y = morph.rebuild(seed, batch, Verifier())
        self.assertEqual(x.to_dict(), y.to_dict())
        self.assertEqual(seed.revision, 0)
        self.assertEqual(len(seed.tendencies["evidence_sensitivity"].support), 0)

    def test_explicit_quarantine_blocks_projection(self):
        class Quarantined:
            algorithm_version = "0.1.0"
            revision = 1858
            tendencies = {str(i): {} for i in range(18)}
        with self.assertRaises(QuarantinedProjectionError):
            morph.context_for(Quarantined(), {"reasoning"})
        with self.assertRaises(QuarantinedProjectionError):
            morph.rebuild(Quarantined(), [], Verifier())

    def test_core_does_not_consume_or_write_local_or_host_state(self):
        from pathlib import Path
        text = Path(morph.__file__).read_text(encoding="utf-8")
        for marker in ("from pathlib", "import os", "import tempfile",
                       "open(", "os.replace(", "requests.", "write_text("):
            self.assertNotIn(marker, text)
        self.assertNotIn("private_memories/", text)


if __name__ == "__main__":
    unittest.main()
