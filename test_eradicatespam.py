import contextlib
import io
import os
import tempfile
import unittest
from unittest import mock

import eradicatespam as es

MAIL = {b"1": b"From: Win Big <promo@spam.example>\r\nSubject: You won\r\n\r\n",
        b"2": b"From: Friend <ann@good.example>\r\nSubject: Lunch?\r\n\r\n",
        b"3": b"From: x@other.example\r\nSubject: =?utf-8?q?Free_crypto_now?=\r\n\r\n"}


class FakeImap:
    def __init__(self, caps=("IMAP4REV1", "MOVE")):
        self.capabilities, self.calls = caps, []

    def select(self, box):
        return "OK", [b"3"]

    def list(self):
        return "OK", [b'(\\HasNoChildren \\Junk) "/" "[Gmail]/Spam"']

    def uid(self, command, *args):
        if command == "SEARCH":
            return "OK", [b"1 2 3"]
        if command == "FETCH":
            return "OK", [(b"", MAIL[args[0]]), b")"]
        self.calls.append((command, *args))
        return "OK", [b""]

    def logout(self):
        pass


class Tests(unittest.TestCase):
    def config(self, **extra):
        return {**es.EMPTY, "block_domains": ["spam.example"], "block_subjects": ["free crypto"], **extra}

    def test_matching_and_allow_list(self):
        c = self.config()
        self.assertTrue(es.match(c, "a@mail.spam.example", "hi"))
        self.assertIsNone(es.match(c, "a@notspam.example", "hi"))
        self.assertIsNone(es.match(self.config(allow=["spam.example"]), "a@spam.example", "free crypto"))
        self.assertIsNone(es.match(self.config(allow=["a@spam.example"]), "a@spam.example", "hi"))

    def test_scan_and_move_only_matches(self):
        imap = FakeImap()
        hits = es.scan(imap, self.config())
        self.assertEqual([h[0] for h in hits], [b"1", b"3"])
        self.assertEqual(es.find_spam_folder(imap), "[Gmail]/Spam")
        self.assertEqual(es.move(imap, [h[0] for h in hits], "[Gmail]/Spam"), 2)
        self.assertEqual({c[0] for c in imap.calls}, {"MOVE"})

    def test_fallback_and_unsafe_server(self):
        imap = FakeImap(("UIDPLUS",))
        es.move(imap, [b"1"], "Junk")
        self.assertIn(("EXPUNGE", b"1"), imap.calls)
        with self.assertRaises(RuntimeError):
            es.move(FakeImap(()), [b"1"], "Junk")

    def test_preview_changes_nothing(self):
        with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()) as out:
            path = os.path.join(d, "c.json")
            es.main(["--config", path, "setup", "imap.example", "me@good.example"])
            es.main(["--config", path, "block", "@spam.example"])
            imap = FakeImap()
            with mock.patch.object(es, "connect", return_value=imap):
                self.assertEqual(es.main(["--config", path, "clean"]), 0)
            self.assertEqual(imap.calls, [])
            self.assertIn("Preview only", out.getvalue())


if __name__ == "__main__":
    unittest.main()
