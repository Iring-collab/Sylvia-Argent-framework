"""AEGIS portable policy regression: synthetic data, trusted-host claims only."""
from dataclasses import replace
import unittest

from argent.aegis.core import policy_runtime as policy
from memory_sync import policy_runtime as legacy


class AegisPortableContractTests(unittest.TestCase):
    def test_legacy_symbols_share_one_single_core_and_version(self):
        for symbol in ("HostAttestation", "GateDecision", "allow_internal_recall",
                       "decide_release", "plan_protected_read", "enforce_output"):
            self.assertIs(getattr(legacy, symbol), getattr(policy, symbol))
        self.assertEqual(policy.POLICY_VERSION, "V1.7")
        self.assertEqual(legacy.POLICY_VERSION, "V1.7")

    def test_v18_or_unknown_host_claim_does_not_inherit_v17_permission(self):
        host = policy.HostAttestation(
            trusted_runtime=True, source_authorized=True,
            policy_version="V1.8", policy_source_verified=True,
            private_context_exposed=True, identity_verified=True,
            private_output_verified=True, evidence_verified=True)
        result, candidate = policy.enforce_output(
            "SYNTHETIC_PRIVATE_SENTINEL", "protected", host)
        self.assertFalse(result.allowed)
        self.assertEqual(result.reason, "policy_not_verified")
        self.assertNotIn("SYNTHETIC_PRIVATE_SENTINEL", candidate)
        for v in ("", "V1.6", "V1.8", "V1.9"):
            with self.subTest(version=v):
                self.assertFalse(policy.decide_release(
                    "protected", replace(host, policy_version=v)).allowed)
        self.assertFalse(policy.decide_release("protected", {
            "trusted_runtime": True, "identity_verified": True,
            "policy_version": "V1.7"}).allowed)

    def test_internal_recall_is_not_public_disclosure_authorization(self):
        host = policy.HostAttestation(
            trusted_runtime=True, source_authorized=True,
            policy_version="V1.7", policy_source_verified=True,
            identity_verified=False, private_output_verified=False,
            private_context_exposed=True, evidence_verified=True)
        self.assertTrue(policy.allow_internal_recall(host).allowed)
        self.assertFalse(policy.decide_release("protected", host).allowed)
        decision, output = policy.enforce_output(
            "SYNTHETIC_PRIVATE_SENTINEL", "public", host)
        self.assertFalse(decision.allowed)
        self.assertNotIn("SYNTHETIC_PRIVATE_SENTINEL", output)

    def test_self_service_only_after_verified_host_claim(self):
        base = policy.HostAttestation(
            trusted_runtime=True, source_authorized=True,
            policy_version="V1.7", policy_source_verified=True,
            private_context_exposed=True, identity_verified=False,
            private_output_verified=False, evidence_verified=True,
            provider_self_service_ready=True)
        self.assertEqual(policy.plan_protected_read(base).next_action,
                         "provider_reauthentication")
        for field in ("trusted_runtime", "source_authorized", "evidence_verified",
                      "policy_source_verified"):
            with self.subTest(field=field):
                self.assertEqual(policy.plan_protected_read(
                    replace(base, **{field: False})).next_action, "none")
        self.assertEqual(policy.plan_protected_read(
            replace(base, policy_version="V1.8")).next_action, "none")


if __name__ == "__main__":
    unittest.main()
