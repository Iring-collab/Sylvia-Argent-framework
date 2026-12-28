import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from local_authority import LocalAuthority
from init_demo import init

class LocalAuthorityTests(unittest.TestCase):
    def test_explicit_read_and_source_hash(self):
        with tempfile.TemporaryDirectory() as temp:
            root=init(Path(temp)/"demo")
            with self.assertRaises(PermissionError):
                LocalAuthority(root).search("orchid")
            a=LocalAuthority(root,allow_content=True)
            hits=a.search("orchid")["results"]
            self.assertEqual(hits[0]["reference"],"events:demo-orchid")
            self.assertNotIn("content",hits[0])
            self.assertEqual(a.resolve(["events:demo-orchid"])["evidence"][0]["record_id"],"demo-orchid")
            self.assertEqual(a.resolve(["events:../../etc/passwd"])["evidence"],[])
            for key, expected in {
                "persona": "argent/polaris/assets/persona/Persona_v1.0.md",
                "privacy_fence": "argent/aegis/rules/Privacy_Fence.md",
                "interim_directives": "argent/aegis/rules/Interim_Directives.md",
            }.items():
                doc = a.persona(key)
                self.assertEqual(doc["document"], key)
                self.assertEqual(Path(doc["path"]).as_posix(), expected)
                self.assertEqual(doc["sha256"], hashlib.sha256((root/expected).read_bytes()).hexdigest())
                with self.assertRaises(PermissionError):
                    LocalAuthority(root).persona(key)
            self.assertEqual(a.resolve(["events:demo-orchid"],1)["evidence"],[])
            replacement={"record_id":"replacement","status":"active","content":"new synthetic event","supersedes":["demo-orchid"]}
            (root/"argent/atlas/memory/events/replacement.json").write_text(json.dumps(replacement),encoding="utf-8")
            self.assertEqual(a.resolve(["events:demo-orchid"])["evidence"],[])
    def test_symlink_not_followed(self):
        with tempfile.TemporaryDirectory() as temp:
            root=init(Path(temp)/"demo")
            a=LocalAuthority(root,allow_content=True)
            external=Path(temp)/"outside.json"
            external.write_text('{"record_id":"outside","status":"active","content":"secret"}')
            (root/"argent/atlas/memory/events/outside.json").symlink_to(external)
            with self.assertRaises(ValueError):
                a.resolve(["events:outside"])
            with self.assertRaises(ValueError):
                a.search("secret")
if __name__=="__main__":
    unittest.main()
