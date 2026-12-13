import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import sync as impl


def command(cwd, *args):
    return subprocess.check_output(["git", *args], cwd=cwd, stderr=subprocess.STDOUT).decode().strip()


def record(root, name, content="test record", source="automated technical test"):
    folder = root / "memory" / "events"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / (name + ".json")).write_text(json.dumps(dict(record_id=name,
        occurred_at="2026-10-27", recorded_at="2026-10-27", type="task_state", status="active",
        source=[source], certainty="explicit",
        content=content)), encoding="utf-8")


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.remote = self.base / "remote.git"
        command(self.base, "init", "--bare", "--initial-branch=main", str(self.remote))
        self.seed = self.base / "seed"
        command(self.base, "clone", str(self.remote), str(self.seed))
        (self.seed / "README.md").write_text("source remains intact", encoding="utf-8")
        command(self.seed, "add", "README.md")
        command(self.seed, "-c", "user.name=Test", "-c", "user.email=test@local.invalid",
                "commit", "-m", "seed")
        command(self.seed, "push", "origin", "main")
        self.a = self.base / "a"
        self.b = self.base / "b"
        self.a.mkdir()
        self.b.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def sync(self, root):
        return impl.sync(root, str(self.remote), retries=2)

    def test_optional_user_words_sha256_is_preserved_through_sync(self):
        """A genuine optional digest must not quarantine an otherwise valid event."""
        import hashlib
        record(self.a, "user-words-hash")
        target = self.a / "memory/events/user-words-hash.json"
        obj = json.loads(target.read_text(encoding="utf-8"))
        obj["user_words"] = "synthetic quotation"
        obj["user_words_sha256"] = hashlib.sha256(obj["user_words"].encode("utf-8")).hexdigest()
        target.write_text(json.dumps(obj, ensure_ascii=False) + "\n", encoding="utf-8")
        before = target.read_bytes()
        self.assertEqual(impl.event_bytes(target), before)
        result = self.sync(self.a)
        self.assertEqual(result["pushed"], 1)
        self.assertEqual(target.read_bytes(), before)
        files = command(self.base, "--git-dir", str(self.remote), "ls-tree", "-r", "--name-only", "main")
        self.assertIn("memory/events/user-words-hash.json", files)

    def test_malformed_user_words_sha256_is_rejected(self):
        record(self.a, "bad-quotation-hash")
        target = self.a / "memory/events/bad-quotation-hash.json"
        obj = json.loads(target.read_text(encoding="utf-8"))
        for invalid in ("", "not-a-digest", "G" * 64, 123, None):
            obj["user_words_sha256"] = invalid
            target.write_text(json.dumps(obj) + "\n", encoding="utf-8")
            with self.assertRaisesRegex(impl.SyncError, "Invalid user_words_sha256"):
                impl.event_bytes(target)

    def test_feature_branch_must_not_fast_forward_or_drop_main_event(self):
        # A long-lived Host host branch is not the memory authority branch.
        # A copied remote event must survive even when main and host diverge.
        command(self.base, "clone", str(self.remote), str(self.a))
        command(self.a, "checkout", "-b", "host-feature")
        (self.a / "host-only.txt").write_text("host changes", encoding="utf-8")
        command(self.a, "add", "host-only.txt")
        command(self.a, "-c", "user.name=Test", "-c", "user.email=test@local.invalid",
                "commit", "-m", "host divergence")
        record(self.seed, "main-remote")
        command(self.seed, "add", "memory/events")
        command(self.seed, "-c", "user.name=Test", "-c", "user.email=test@local.invalid",
                "commit", "-m", "main event")
        command(self.seed, "push", "origin", "main")
        source = self.seed / "memory/events/main-remote.json"
        copied = self.a / "memory/events/main-remote.json"
        copied.parent.mkdir(parents=True, exist_ok=True)
        copied.write_bytes(source.read_bytes())
        before = copied.read_bytes()
        head = command(self.a, "rev-parse", "HEAD")
        result = impl.advance_local_checkout(self.a, "main")
        self.assertEqual(result["state"], "skipped_non_target_branch")
        self.assertEqual(result["current_branch"], "host-feature")
        self.assertEqual(command(self.a, "rev-parse", "HEAD"), head)
        self.assertEqual(copied.read_bytes(), before)

    def test_diverged_local_main_does_not_release_untracked_event(self):
        command(self.base, "clone", str(self.remote), str(self.a))
        (self.a / "local.txt").write_text("local main work", encoding="utf-8")
        command(self.a, "add", "local.txt")
        command(self.a, "-c", "user.name=Test", "-c", "user.email=test@local.invalid",
                "commit", "-m", "local main commit")
        record(self.seed, "main-remote")
        command(self.seed, "add", "memory/events")
        command(self.seed, "-c", "user.name=Test", "-c", "user.email=test@local.invalid",
                "commit", "-m", "remote main event")
        command(self.seed, "push", "origin", "main")
        copied = self.a / "memory/events/main-remote.json"
        copied.parent.mkdir(parents=True, exist_ok=True)
        copied.write_bytes((self.seed / "memory/events/main-remote.json").read_bytes())
        before = copied.read_bytes()
        result = impl.advance_local_checkout(self.a, "main")
        self.assertEqual(result["state"], "diverged_local_ahead")
        self.assertEqual(copied.read_bytes(), before)

    def test_clean_main_still_fast_forwards(self):
        command(self.base, "clone", str(self.remote), str(self.a))
        record(self.seed, "new-main")
        command(self.seed, "add", "memory/events")
        command(self.seed, "-c", "user.name=Test", "-c", "user.email=test@local.invalid",
                "commit", "-m", "new main")
        command(self.seed, "push", "origin", "main")
        result = impl.advance_local_checkout(self.a, "main")
        self.assertEqual(result["state"], "advanced")
        self.assertEqual((self.a / "memory/events/new-main.json").read_bytes(),
                         (self.seed / "memory/events/new-main.json").read_bytes())

    def test_two_devices_round_trip_and_idempotence(self):
        record(self.a, "first")
        (self.a / "private-unrelated.txt").write_text("never upload")
        first = self.sync(self.a)
        self.assertEqual(first["pushed"], 1)
        self.assertEqual(first["delivery_status"], "remote_verified")
        self.assertEqual(first["attention_status"], "clear")
        self.assertEqual(first["attention_reasons"], [])
        self.assertEqual(self.sync(self.b)["pulled"], 1)
        self.assertEqual((self.a / "memory/events/first.json").read_bytes(),
                         (self.b / "memory/events/first.json").read_bytes())
        before = command(self.base, "--git-dir", str(self.remote), "rev-parse", "main")
        self.assertEqual(self.sync(self.a)["pushed"], 0)
        after = command(self.base, "--git-dir", str(self.remote), "rev-parse", "main")
        self.assertEqual(before, after)
        files = command(self.base, "--git-dir", str(self.remote), "ls-tree", "-r", "--name-only", "main")
        self.assertNotIn("private-unrelated", files)

    def test_new_transfer_preserves_bom_and_crlf_source_bytes(self):
        record(self.a, 'raw-transport')
        source = self.a / 'memory/events/raw-transport.json'
        original = b'\xef\xbb\xbf' + (json.dumps(json.loads(source.read_text()), indent=2)
                                         + '\n').replace('\n', '\r\n').encode()
        source.write_bytes(original)
        self.sync(self.a)
        self.sync(self.b)
        self.assertEqual(source.read_bytes(), original)
        self.assertEqual((self.b / 'memory/events/raw-transport.json').read_bytes(), original)

    def test_isolated_checkout_materializes_events_only(self):
        record(self.a, "sparse-event")
        real_git = impl.git
        observed = []

        def checked_git(cwd, *args):
            result = real_git(cwd, *args)
            if args[0] == "checkout":
                observed.append(str(cwd))
                self.assertFalse((Path(cwd) / "README.md").exists())
                self.assertFalse((Path(cwd) / "visual").exists())
            return result

        with patch.object(impl, "git", side_effect=checked_git):
            self.assertEqual(self.sync(self.a)["pushed"], 1)
        self.assertTrue(observed)
        self.assertIn("README.md", command(self.base, "--git-dir", str(self.remote),
                                          "ls-tree", "-r", "--name-only", "main"))

    def test_semantic_reader_uncertainty_blocks_publication_even_if_transport_scan_passed(self):
        record(self.a, "synthetic-clean", "transport-valid source")
        calls = []
        def semantic_preview(root, *, allow_partial=False):
            calls.append(allow_partial)
            if not allow_partial:
                self.fail("strict publication must be blocked by semantic reader uncertainty")
            return {"records": 1, "review_counts": {"unreadable_sources": 1},
                    "recovery_status": "partial_unverified_supersession"}
        with patch.object(impl, "materialize", side_effect=semantic_preview):
            result = self.sync(self.a)
        self.assertEqual(calls, [True, True])
        self.assertEqual(result["state"], "partial")
        self.assertFalse(result["index_materialized"])
        self.assertEqual(result["index_publication_status"], "partial_preview_only")
        self.assertIn("unreadable_event_source", result["attention_reasons"])
        self.assertFalse((self.a / "memory/merged/index.json").exists())

    def test_partial_sync_leaves_previous_strict_index_unchanged(self):
        record(self.a, "healthy-index", "known good event")
        healthy = self.sync(self.a)
        self.assertTrue(healthy["index_materialized"])
        merged = self.a / "memory/merged"
        names = ("index.json", "index.md", "bootstrap.md")
        original = {name: (merged / name).read_bytes() for name in names}
        future = self.a / "memory/events/unsupported.json"
        future.write_text('{"record_id":"unsupported","type":"future_unknown"}',
                          encoding="utf-8")
        partial = self.sync(self.a)
        self.assertEqual(partial["state"], "partial")
        self.assertFalse(partial["index_materialized"])
        self.assertEqual(partial["index_publication_status"], "partial_preview_only")
        self.assertEqual({name: (merged / name).read_bytes() for name in names}, original)
        self.assertTrue(future.exists())

    def test_sync_materializes_merged_view_after_pulling_duplicate_memory(self):
        record(self.a, "preference-a", "Use natural concise Chinese", source="local chat A")
        self.sync(self.a)
        record(self.b, "preference-b", "Use natural concise Chinese", source="cloud chat B")
        result = self.sync(self.b)
        self.assertEqual(result["merged_records"], 2)
        self.assertTrue(result["index_materialized"])
        self.assertEqual(result["index_publication_status"], "strict_materialized")
        index = json.loads((self.b / "memory/merged/index.json").read_text(encoding="utf-8"))
        self.assertEqual(len(index["active"]), 1)
        self.assertEqual(index["active"][0]["record_ids"], ["preference-a", "preference-b"])
        self.assertEqual(index["active"][0]["sources"], ["cloud chat B", "local chat A"])
        self.assertEqual(index["input_count"], 2)

    def test_outage_keeps_outbox_then_recovers(self):
        record(self.a, "pending")
        raw = (self.a / "memory/events/pending.json").read_bytes()
        with self.assertRaises(impl.SyncError):
            impl.sync(self.a, str(self.base / "missing.git"), retries=1)
        self.assertEqual(json.loads((self.a / ".memory-sync/status.json").read_text())["state"], "pending")
        self.assertEqual((self.a / "memory/events/pending.json").read_bytes(), raw)
        self.assertEqual(self.sync(self.a)["pushed"], 1)

    def test_collision_preserves_both_versions(self):
        record(self.a, "same", "version one")
        self.sync(self.a)
        record(self.b, "same", "version two")
        with self.assertRaisesRegex(impl.SyncError, "collision"):
            self.sync(self.b)
        self.assertIn("version two", (self.b / "memory/events/same.json").read_text())
        self.assertIn("version one", command(self.base, "--git-dir", str(self.remote),
                                             "show", "main:memory/events/same.json"))

    def _allowlist(self, root, name, before, after, authorization=True):
        folder = root / "memory_sync"
        folder.mkdir(parents=True, exist_ok=True)
        entry = {"path": "memory/events/" + name + ".json",
                 "from_sha256": before, "to_sha256": after, "kind": "real_name_redaction"}
        if authorization:
            entry["authorization"] = {"authorized_by": "test", "source": "unit test"}
        (folder / "authorized_redactions.json").write_text(
            json.dumps({"schema": 1, "entries": [entry]}), encoding="utf-8")

    def test_authorized_redaction_pushes_exact_transition(self):
        record(self.a, "redacted", "name is here")
        self.sync(self.a)
        self.sync(self.b)
        event_b = self.b / "memory/events/redacted.json"
        before = impl.hashlib.sha256(event_b.read_bytes()).hexdigest()
        record(self.b, "redacted", "name is [redacted]")
        after = impl.hashlib.sha256(event_b.read_bytes()).hexdigest()
        self._allowlist(self.b, "redacted", before, after)
        result = self.sync(self.b)
        self.assertEqual(result["delivery_status"], "remote_verified")
        self.assertIn("[redacted]", command(self.base, "--git-dir", str(self.remote),
                                            "show", "main:memory/events/redacted.json"))

    def test_authorized_redaction_still_rejects_a_second_edit(self):
        record(self.a, "redacted", "name is here")
        self.sync(self.a)
        self.sync(self.b)
        event_b = self.b / "memory/events/redacted.json"
        before = impl.hashlib.sha256(event_b.read_bytes()).hexdigest()
        record(self.b, "redacted", "name is [redacted]")
        after = impl.hashlib.sha256(event_b.read_bytes()).hexdigest()
        self._allowlist(self.b, "redacted", before, after)
        record(self.b, "redacted", "name is [redacted] again")
        with self.assertRaisesRegex(impl.SyncError, "collision"):
            self.sync(self.b)

    def test_allowlist_entry_without_authorization_is_rejected(self):
        record(self.a, "redacted", "name is here")
        self.sync(self.a)
        self.sync(self.b)
        event_b = self.b / "memory/events/redacted.json"
        before = impl.hashlib.sha256(event_b.read_bytes()).hexdigest()
        record(self.b, "redacted", "name is [redacted]")
        after = impl.hashlib.sha256(event_b.read_bytes()).hexdigest()
        self._allowlist(self.b, "redacted", before, after, authorization=False)
        with self.assertRaisesRegex(impl.SyncError, "authorization"):
            self.sync(self.b)

    def test_crlf_and_lf_event_copies_are_idempotent(self):
        record(self.a, "portable-event")
        event_a = self.a / "memory/events/portable-event.json"
        obj = json.loads(event_a.read_text(encoding="utf-8"))
        pretty = (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        event_a.write_bytes(pretty.replace(b"\n", b"\r\n"))
        self.assertEqual(self.sync(self.a)["pushed"], 1)

        record(self.b, "portable-event")
        event_b = self.b / "memory/events/portable-event.json"
        obj = json.loads(event_b.read_text(encoding="utf-8"))
        event_b.write_bytes((json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        result = self.sync(self.b)
        self.assertEqual(result["pushed"], 0)
        self.assertEqual(result["pulled"], 0)

    def test_non_fast_forward_push_retries_without_losing_remote_event(self):
        record(self.a, "writer-a")
        record(self.b, "writer-b")
        real_git = impl.git
        raced = False

        def race(cwd, *args):
            nonlocal raced
            if args[0] == "push" and not raced:
                raced = True
                self.sync(self.b)
            return real_git(cwd, *args)

        with patch.object(impl, "git", race), patch.object(impl.time, "sleep"):
            result = self.sync(self.a)
        self.assertTrue(raced)
        self.assertEqual(result["pushed"], 1)
        self.assertTrue((self.a / "memory/events/writer-b.json").exists())
        self.sync(self.b)
        self.assertTrue((self.b / "memory/events/writer-a.json").exists())

    def test_denied_write_retains_pending_event(self):
        hook = self.remote / "hooks" / "pre-receive"
        hook.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
        hook.chmod(0o755)
        record(self.a, "denied")
        with self.assertRaises(impl.SyncError), patch.object(impl.time, "sleep"):
            self.sync(self.a)
        self.assertTrue((self.a / "memory/events/denied.json").exists())
        self.assertEqual(json.loads((self.a / ".memory-sync/status.json").read_text())["state"], "pending")

    def test_invalid_record_never_uploaded(self):
        record(self.a, "bad")
        (self.a / "memory/events/bad.json").write_text('{"record_id":"bad"}')
        original = (self.a / "memory/events/bad.json").read_bytes()
        result = self.sync(self.a)
        self.assertEqual(result["state"], "partial")
        self.assertEqual(result["quarantined_count"], 1)
        self.assertEqual((self.a / "memory/events/bad.json").read_bytes(), original)
        files = command(self.base, "--git-dir", str(self.remote), "ls-tree", "-r", "--name-only", "main")
        self.assertNotIn("bad.json", files)

    def test_unknown_upstream_preserved_while_valid_local_pushes_and_pulls(self):
        import hashlib
        record(self.seed, "valid-remote", "valid distant memory")
        opaque_path = self.seed / "memory/events/future.json"
        original = b'{"record_id":"future","type":"temporary_experiment","episode":"opaque"}\n'
        opaque_path.write_bytes(original)
        command(self.seed, "add", "memory/events")
        command(self.seed, "-c", "user.name=Test", "-c", "user.email=test@local.invalid",
                "commit", "-m", "seed known and unknown sources")
        command(self.seed, "push", "origin", "main")
        record(self.a, "valid-local", "locally composed memory")
        result = self.sync(self.a)
        self.assertEqual(result["state"], "partial")
        self.assertEqual(result["pushed"], 1)
        self.assertEqual(result["pulled"], 2)
        self.assertEqual(result["quarantined_count"], 1)
        self.assertEqual(result["delivery_status"], "remote_verified")
        self.assertEqual(result["attention_status"], "review_required")
        self.assertIn("unreadable_event_source", result["attention_reasons"])
        self.assertEqual(result["review_counts"]["unreadable_sources"], 1)
        self.assertEqual((self.a / "memory/events/future.json").read_bytes(), original)
        quarantine = json.loads((self.a / ".memory-sync/quarantine.json").read_text())
        self.assertEqual(quarantine["count"], 1)
        self.assertEqual(quarantine["sources"][0]["sha256"], hashlib.sha256(original).hexdigest())
        self.assertNotIn("opaque", (self.a / ".memory-sync/quarantine.json").read_text())
        # The quarantine is reported, but a partial projection cannot be published.
        self.assertFalse(result["index_materialized"])
        self.assertEqual(result["index_publication_status"], "partial_preview_only")
        self.assertEqual(result["preview_records"], 2)
        self.assertEqual(result["view_recovery_status"], "partial_unverified_supersession")
        self.assertFalse((self.a / "memory/merged/index.json").exists())
        remote_files = command(self.base, "--git-dir", str(self.remote),
                               "ls-tree", "-r", "--name-only", "main")
        self.assertIn("memory/events/future.json", remote_files)
        self.assertIn("memory/events/valid-local.json", remote_files)
        second = self.sync(self.a)
        self.assertEqual(second["state"], "partial")
        self.assertEqual(second["pushed"], 0)
        self.assertEqual(second["pulled"], 0)

    def test_revision_fork_is_review_required_even_when_sync_succeeds(self):
        record(self.a, "old", "original value")
        for name, value in (("new-a", "correction A"), ("new-b", "correction B")):
            record(self.a, name, value)
            path = self.a / "memory/events" / (name + ".json")
            payload = json.loads(path.read_text(encoding="utf-8"))
            payload["supersedes"] = ["old"]
            path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        result = self.sync(self.a)
        self.assertEqual(result["state"], "synced")
        self.assertEqual(result["delivery_status"], "remote_verified")
        self.assertEqual(result["quarantined_count"], 0)
        self.assertEqual(result["attention_status"], "review_required")
        self.assertEqual(result["attention_reasons"], ["supersession_forks"])
        self.assertEqual(result["review_counts"]["supersession_forks"], 1)
        saved = json.loads((self.a / ".memory-sync/status.json").read_text())
        self.assertEqual(saved["attention_reasons"], ["supersession_forks"])

    def test_local_unknown_stays_unpublished_but_good_event_syncs(self):
        record(self.a, "good", "allowed event")
        bad = self.a / "memory/events/not-yet-supported.json"
        bad.write_text('{"record_id":"not-yet-supported","type":"future_type"}')
        raw = bad.read_bytes()
        result = self.sync(self.a)
        self.assertEqual(result["state"], "partial")
        self.assertEqual(result["pushed"], 1)
        self.assertEqual(result["quarantined_local_unpublished"], 1)
        self.assertEqual(bad.read_bytes(), raw)
        remote_files = command(self.base, "--git-dir", str(self.remote),
                               "ls-tree", "-r", "--name-only", "main")
        self.assertNotIn("not-yet-supported.json", remote_files)
        self.assertEqual(self.sync(self.b)["pulled"], 1)
        self.assertFalse((self.b / "memory/events/not-yet-supported.json").exists())

    def test_symlink_events_directory_cannot_escape_root(self):
        outside = self.base / "outside"
        outside.mkdir()
        (self.a / "memory").mkdir()
        try:
            (self.a / "memory/events").symlink_to(outside, target_is_directory=True)
        except OSError:
            self.skipTest("This account cannot create symbolic links")
        with self.assertRaises(impl.SyncError):
            self.sync(self.a)
        self.assertEqual(list(outside.iterdir()), [])

    def test_atomic_publication_does_not_replace_existing_file(self):
        target = self.a / "existing.json"
        impl.atomic_new(target, b"original")
        with self.assertRaises(FileExistsError):
            impl.atomic_new(target, b"replacement")
        self.assertEqual(target.read_bytes(), b"original")
        self.assertEqual(list(self.a.glob(".incoming-*")), [])

    def test_invalid_source_types_are_rejected(self):
        record(self.a, "schema")
        target = self.a / "memory/events/schema.json"
        valid = json.loads(target.read_text())
        for source in ("legacy string", [], [""], [42]):
            target.write_text(json.dumps(dict(valid, source=source)), encoding="utf-8")
            with self.assertRaises(impl.SyncError):
                impl.event_bytes(target)
        target.write_text("[]", encoding="utf-8")
        with self.assertRaises(impl.SyncError):
            impl.event_bytes(target)

    def test_contending_sync_does_not_overwrite_healthy_status(self):
        impl.write_status(self.a, dict(state="synced", remote_commit="known"))
        before = (self.a / ".memory-sync/status.json").read_bytes()
        with impl.lock(self.a):
            with self.assertRaises(impl.BusyError):
                self.sync(self.a)
        self.assertEqual(before, (self.a / ".memory-sync/status.json").read_bytes())

    def test_cli_script_mode_quarantines_unknown_remote_event_without_exception_split(self):
        """CLI __main__ must catch event_reader.SyncError from the same module."""
        record(self.seed, "known-remote", "valid record from remote")
        future = self.seed / "memory/events/future.json"
        raw = json.dumps(dict(record_id="future", occurred_at="2026-10-27",
            recorded_at="2026-10-27", type="future_experiment",
            status="active", source=["synthetic test"], certainty="explicit",
            content="synthetic unsupported format", episode="future field")).encode("utf-8")
        future.write_bytes(raw)
        command(self.seed, "add", "memory/events")
        command(self.seed, "-c", "user.name=Test", "-c", "user.email=test@local.invalid",
                "commit", "-m", "seed synthetic legacy incompatibility")
        command(self.seed, "push", "origin", "main")
        record(self.a, "known-local", "valid record from CLI")
        cli = subprocess.run([sys.executable, str(Path(__file__).with_name("sync.py")),
            "--root", str(self.a), "--remote", str(self.remote)],
            cwd=self.base, capture_output=True, text=True, timeout=45)
        self.assertEqual(cli.returncode, 0, cli.stderr[-1200:])
        status = json.loads((self.a / ".memory-sync/status.json").read_text())
        self.assertEqual(status["state"], "partial")
        self.assertEqual(status["quarantined_count"], 1)
        self.assertEqual(status["pushed"], 1)
        self.assertEqual(status["pulled"], 2)
        self.assertEqual((self.a / "memory/events/future.json").read_bytes(), raw)
        self.assertFalse(status["index_materialized"])
        self.assertEqual(status["index_publication_status"], "partial_preview_only")
        self.assertEqual(status["preview_records"], 2)
        self.assertFalse((self.a / "memory/merged/index.json").exists())

    def test_watcher_uploads_new_file_without_manual_sync_call(self):
        proc = subprocess.Popen([sys.executable, str(Path(__file__).with_name("sync.py")),
            "--root", str(self.a), "--remote", str(self.remote), "--watch", "--interval", "1"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 20
            while not (self.a / ".memory-sync/status.json").exists():
                self.assertIsNone(proc.poll())
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.1)
            record(self.a, "automatic", "created after watcher started")
            while True:
                status = json.loads((self.a / ".memory-sync/status.json").read_text())
                if status.get("state") == "synced" and status.get("events") == 1:
                    break
                self.assertIsNone(proc.poll())
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.1)
            self.sync(self.b)
            self.assertEqual((self.a / "memory/events/automatic.json").read_bytes(),
                             (self.b / "memory/events/automatic.json").read_bytes())
        finally:
            proc.terminate()
            proc.wait(timeout=10)


if __name__ == "__main__":
    unittest.main(verbosity=2)

