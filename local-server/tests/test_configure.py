"""configure_plugin must merge into credentials.json, never clobber it."""

import json
import tempfile
import unittest
from pathlib import Path

import os
import stat

from scripts.configure_plugin import configure, ensure_server_token, main

LOCAL = "http://127.0.0.1:8787"
TOKEN = "t" * 43


class ConfigureTest(unittest.TestCase):
    def setUp(self):
        self._dir = tempfile.TemporaryDirectory()
        self.path = Path(self._dir.name) / ".deeplake" / "credentials.json"

    def tearDown(self):
        self._dir.cleanup()

    def read(self):
        return json.loads(self.path.read_text(encoding="utf-8"))

    def test_fresh_install_gets_everything_the_plugin_needs(self):
        configure(self.path, LOCAL, TOKEN)
        creds = self.read()
        self.assertEqual(creds["apiUrl"], LOCAL)
        self.assertIs(creds["autoupdate"], False)
        # loadConfig() returns null without both of these.
        self.assertEqual(creds["token"], TOKEN)
        self.assertTrue(creds["orgId"])
        self.assertEqual(creds["workspaceId"], "default")
        self.assertFalse(self.path.with_name("credentials.json.cloud-backup").exists())

    def test_existing_keys_survive_and_cloud_file_is_backed_up_once(self):
        self.path.parent.mkdir(parents=True)
        cloud = {"token": "real-jwt", "orgId": "org-1", "workspaceId": "team",
                 "userName": "someone", "apiUrl": "https://api.deeplake.ai",
                 "autoupdate": True, "custom": [1, 2]}
        self.path.write_text(json.dumps(cloud), encoding="utf-8")

        configure(self.path, LOCAL, TOKEN)
        creds = self.read()
        self.assertEqual(creds["apiUrl"], LOCAL)
        self.assertIs(creds["autoupdate"], False)
        self.assertEqual(creds["token"], TOKEN)
        for key in ("orgId", "workspaceId", "userName", "custom"):
            self.assertEqual(creds[key], cloud[key], key)

        backup = self.path.with_name("credentials.json.cloud-backup")
        self.assertEqual(json.loads(backup.read_text(encoding="utf-8")), cloud)

        # A second run must not overwrite the backup with the local config.
        configure(self.path, LOCAL, TOKEN)
        self.assertEqual(json.loads(backup.read_text(encoding="utf-8")), cloud)

    def test_unreadable_file_is_left_alone(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_text("{not json", encoding="utf-8")
        with self.assertRaises(SystemExit):
            configure(self.path, LOCAL, TOKEN)
        self.assertEqual(self.path.read_text(encoding="utf-8"), "{not json")


    def test_server_token_is_random_private_and_stable(self):
        cfg = Path(self._dir.name) / ".housemind" / "server.json"
        first = ensure_server_token(cfg)
        self.assertGreaterEqual(len(first), 40)
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(cfg.stat().st_mode), 0o600)
        # Re-running setup must reuse it, or the plugin's copy goes stale.
        self.assertEqual(ensure_server_token(cfg), first)
        other = Path(self._dir.name) / "other" / "server.json"
        self.assertNotEqual(ensure_server_token(other), first)

    def test_main_writes_the_same_token_to_both_files(self):
        cfg = Path(self._dir.name) / ".housemind" / "server.json"
        main(["--path", str(self.path), "--server-config", str(cfg)])
        server_token = json.loads(cfg.read_text(encoding="utf-8"))["token"]
        self.assertEqual(self.read()["token"], server_token)
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)


if __name__ == "__main__":
    unittest.main()
