import unittest
from argent.weave.core.change_scope import scope


class ChangeScopeTests(unittest.TestCase):
    def test_eleven_subsystems_classified(self):
        self.assertEqual(scope("argent/polaris/core/governance_paths.py"), "persona")
        self.assertEqual(scope("argent/aegis/core/policy_runtime.py"), "persona")
        self.assertEqual(scope("argent/morph/core/affect-math-v4.mjs"), "persona")
        for mod in ("atlas", "weave", "lantern", "silverline", "beacon", "volition", "incarnation"):
            self.assertEqual(scope(f"argent/{mod}/README.md"), "sync_runtime")
        self.assertEqual(scope("argent/incarnation/action.schema.json"), "sync_runtime")
        self.assertEqual(scope("argent/incarnation/recovery.schema.json"), "sync_runtime")
        self.assertEqual(scope("argent/registry.json"), "sync_runtime")
        self.assertEqual(scope("argent/pulse/core/signal-engine.mjs"), "other_runtime")
        self.assertEqual(scope("argent/atlas/memory/events/e1.json"), "events")


if __name__ == "__main__":
    unittest.main()
