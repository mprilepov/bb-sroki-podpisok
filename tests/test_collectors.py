"""Collector checks: redirect blocking, resets states, --gmail, manual date."""
import importlib.util
import json
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent / "collectors"


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pool = load("collect_pool", "collect-pool.py")
refresh = load("refresh", "refresh.py")


class Server:
    """Local HTTP server: 'redirect' answers 302 to target, else records headers."""

    def __init__(self, redirect_to=None):
        self.seen = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                outer.seen.append(dict(self.headers))
                if redirect_to:
                    self.send_response(302)
                    self.send_header("Location", redirect_to)
                    self.end_headers()
                else:
                    body = b'{"credits": []}'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.httpd = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d/x" % self.httpd.server_port
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class RedirectTests(unittest.TestCase):
    def setUp(self):
        self.target = Server()
        self.start = Server(redirect_to=self.target.url)

    def tearDown(self):
        self.start.close()
        self.target.close()

    def test_stock_urllib_would_forward_the_token(self):
        # Why the guard exists: the default opener follows the 302 and sends
        # Authorization to the new address.
        req = urllib.request.Request(self.start.url, headers={"Authorization": "Bearer SECRET"})
        urllib.request.urlopen(req, timeout=5).read()
        self.assertEqual(self.target.seen[0].get("Authorization"), "Bearer SECRET")

    def test_provider_get_refuses_redirect(self):
        with mock.patch.object(pool, "PROVIDER_URLS", frozenset({self.start.url})):
            with self.assertRaises(urllib.error.HTTPError) as caught:
                pool.provider_get(self.start.url, {"Authorization": "Bearer SECRET"})
        self.assertIsInstance(caught.exception, pool.RedirectBlocked)
        self.assertEqual(caught.exception.code, 302)
        self.assertEqual(self.target.seen, [], "redirect target must get no request")

    def test_redirect_makes_resets_unavailable(self):
        account = {"codexAccountId": "acc"}
        with mock.patch.object(pool, "PROVIDER_URLS", frozenset({self.start.url})), \
                mock.patch.object(pool, "CHATGPT_RESETS_URL", self.start.url):
            result = pool.codex_resets({"accessToken": "SECRET"}, account)
        self.assertIsNone(result["resets"])
        self.assertEqual(result["resetsError"], "RedirectBlocked")
        self.assertEqual(self.target.seen, [])

    def test_only_fixed_provider_urls(self):
        with self.assertRaises(ValueError):
            pool.provider_get("https://example.com/backend-api/x", {"Authorization": "Bearer SECRET"})
        for url in pool.PROVIDER_URLS:
            self.assertTrue(url.startswith("https://"))


def iso(delta):
    return (datetime.now(timezone.utc) + delta).isoformat().replace("+00:00", "Z")


class ResetsTests(unittest.TestCase):
    account = {"codexAccountId": "acc"}

    def run_with(self, answer):
        def fake(credentials, account, url):
            self.assertEqual(url, pool.CHATGPT_RESETS_URL)
            if isinstance(answer, Exception):
                raise answer
            return answer
        with mock.patch.object(pool, "chatgpt_get", fake):
            return pool.codex_resets({"accessToken": "t"}, self.account)

    def test_available_resets(self):
        result = self.run_with({"credits": [
            {"status": "available", "expires_at": iso(timedelta(days=14))},
            {"status": "available", "expires_at": iso(timedelta(days=3))},
            {"status": "used", "expires_at": iso(timedelta(days=9))},
            {"status": "available", "expires_at": iso(timedelta(days=-1))},
            {"status": "available", "is_supported_by_plan": False, "expires_at": iso(timedelta(days=9))},
        ]})
        self.assertEqual(len(result["resets"]), 2)
        self.assertLess(result["resets"][0], result["resets"][1])
        self.assertIsNotNone(result["resetsCheckedAt"])

    def test_zero_resets_is_a_real_answer(self):
        result = self.run_with({"credits": []})
        self.assertEqual(result["resets"], [])
        self.assertIsNotNone(result["resetsCheckedAt"])
        self.assertNotIn("resetsError", result)

    def test_api_error(self):
        error = urllib.error.HTTPError(pool.CHATGPT_RESETS_URL, 500, "boom", {}, None)
        result = self.run_with(error)
        self.assertIsNone(result["resets"])
        self.assertIsNone(result["resetsCheckedAt"])
        self.assertEqual(result["resetsError"], "HTTPError")

    def test_malformed_answer(self):
        result = self.run_with({"credits": "nope"})
        self.assertIsNone(result["resets"])


class RefreshTests(unittest.TestCase):
    def test_manual_date_keeps_resets(self):
        future = (datetime.now(timezone.utc) + timedelta(days=20)).date().isoformat()
        records = {"codex:a@b.c": {"paidUntil": None, "note": "Дата уточняется",
                                   "resets": ["2099-01-01T00:00:00+00:00"],
                                   "resetsCheckedAt": "2026-12-12T10:00:00+00:00"}}
        out = refresh.merge(records, {}, {"codex:a@b.c": {"paidUntil": future}})
        entry = out["codex:a@b.c"]
        self.assertEqual(entry["paidUntil"], future)
        self.assertEqual(entry["resets"], ["2099-01-01T00:00:00+00:00"])
        self.assertEqual(entry["resetsCheckedAt"], "2026-12-12T10:00:00+00:00")

    def test_manual_date_keeps_failed_resets_state(self):
        future = (datetime.now(timezone.utc) + timedelta(days=20)).date().isoformat()
        records = {"codex:a@b.c": {"paidUntil": None, "resets": None,
                                   "resetsCheckedAt": None, "resetsError": "HTTPError"}}
        entry = refresh.merge(records, {}, {"codex:a@b.c": {"paidUntil": future}})["codex:a@b.c"]
        self.assertEqual(entry["paidUntil"], future)
        self.assertEqual(entry["resetsError"], "HTTPError")

    def run_main(self, args):
        calls = []

        def fake_collect(argv):
            calls.append(argv)
            return {} if "collect-mail.mjs" in argv else {"codex:a@b.c": {"resets": []}}

        with mock.patch.object(refresh, "collect", fake_collect), \
                mock.patch.object(refresh, "write", lambda records: None), \
                mock.patch.object(refresh, "read_manual", lambda: {}):
            refresh.main(args)
        return calls

    def test_no_gmail_without_flag(self):
        calls = self.run_main([])
        self.assertEqual(len(calls), 1)
        self.assertTrue(all("collect-mail.mjs" not in argv for argv in calls))

    def test_gmail_only_with_flag(self):
        calls = self.run_main(["--gmail"])
        self.assertTrue(any("collect-mail.mjs" in argv for argv in calls))

    def test_unknown_flag_rejected(self):
        with self.assertRaises(SystemExit):
            self.run_main(["--mail"])


if __name__ == "__main__":
    unittest.main()
