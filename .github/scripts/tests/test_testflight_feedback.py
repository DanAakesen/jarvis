"""Offline unit tests for TestFlight feedback parsing, filtering, and formatting."""

import io
from pathlib import Path
import tempfile
import unittest

from hermetic import setUpModule  # noqa: F401
import testflight_feedback as tf

SYNTHETIC_PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
SYNTHETIC_JPG = b"\xff\xd8\xff\xe0" + b"\x00" * 16


def synthetic_crash_log(frame_count: int = 45) -> str:
    frames = [
        f"{i:<3} ExampleApp  0x000000010000{i:04x} frame_{i} + {i * 4}"
        for i in range(frame_count)
    ]
    return "\n".join(
        [
            "Incident Identifier: 00000000-0000-0000-0000-000000000000",
            "Version: 1.0 (180)",
            "Exception Type: EXC_BAD_ACCESS (SIGSEGV)",
            "Exception Codes: KERN_INVALID_ADDRESS at 0x0000000000000000",
            "Termination Reason: SIGNAL 11 Segmentation fault: 11",
            "Triggered by Thread: 0",
            "",
            "Thread 0 Crashed:: Dispatch queue: com.apple.main-thread",
            *frames,
            "",
            "Thread 1:",
            "0   libsystem_kernel.dylib  0x0000000100000000 mach_msg + 8",
        ]
    )


class InputParsingTests(unittest.TestCase):
    def test_limit_defaults_and_bounds(self):
        self.assertEqual(tf.parse_limit(None), 20)
        self.assertEqual(tf.parse_limit(""), 20)
        self.assertEqual(tf.parse_limit("5"), 5)
        self.assertEqual(tf.parse_limit("200"), 200)
        for bad in ("0", "-1", "201", "abc", "12.5"):
            with self.subTest(raw=bad), self.assertRaises(ValueError):
                tf.parse_limit(bad)

    def test_since_filtering_date_and_timestamp(self):
        day_cutoff = tf.parse_since("2026-12-12")
        self.assertTrue(tf.is_newer_than_since("2026-12-12T00:00:00Z", day_cutoff))
        self.assertTrue(tf.is_newer_than_since("2026-12-12T10:30:00Z", day_cutoff))
        self.assertFalse(tf.is_newer_than_since("2026-12-11T23:59:59Z", day_cutoff))

        ts_cutoff = tf.parse_since("2026-12-12T10:00:00Z")
        self.assertFalse(tf.is_newer_than_since("2026-12-12T10:00:00Z", ts_cutoff))
        self.assertTrue(tf.is_newer_than_since("2026-12-12T10:00:01Z", ts_cutoff))
        self.assertTrue(tf.is_newer_than_since(None, ts_cutoff))

        with self.assertRaises(ValueError):
            tf.parse_since("not-a-date")


class FormattingAndDownloadTests(unittest.TestCase):
    def test_crash_excerpt_keeps_headers_and_prints_entire_crashed_thread(self):
        excerpt = tf.format_crash_excerpt(synthetic_crash_log(frame_count=45))
        self.assertIn("Version: 1.0 (180)", excerpt)
        self.assertIn("Exception Type: EXC_BAD_ACCESS (SIGSEGV)", excerpt)
        self.assertIn("Triggered by Thread: 0", excerpt)
        self.assertIn("Thread 0 Crashed:: Dispatch queue: com.apple.main-thread", excerpt)
        # All 45 frames must be present, not truncated at 30.
        self.assertTrue(any("frame_0" in line for line in excerpt))
        self.assertTrue(any("frame_35" in line for line in excerpt))
        self.assertTrue(any("frame_44" in line for line in excerpt))
        self.assertFalse(any("Thread 1:" in line for line in excerpt))

    def test_run_feedback_downloads_screenshots_and_hides_signed_urls(self):
        signed_url_1 = "https://cdn.example.invalid/signed/shot-one?sig=secret-token-1"
        signed_url_2 = "https://cdn.example.invalid/signed/shot-two?sig=secret-token-2"
        expired_url = "https://cdn.example.invalid/signed/expired?sig=secret-token-3"

        screenshot_response = {
            "data": [
                {
                    "id": "ss-new",
                    "attributes": {
                        "createdDate": "2026-12-12T08:15:30Z",
                        "comment": "Synthetic layout check",
                        "email": "tester@example.invalid",
                        "deviceModel": "iPhone17,1",
                        "osVersion": "26.2",
                        "screenshots": [
                            {"url": signed_url_1, "width": 1179, "height": 2556},
                            {"url": signed_url_2, "width": 1179, "height": 2556},
                            {"url": expired_url, "width": 1179, "height": 2556},
                        ],
                    },
                    "relationships": {
                        "build": {"data": {"type": "builds", "id": "b-180"}}
                    },
                },
                {
                    "id": "ss-old",
                    "attributes": {
                        "createdDate": "2026-12-10T08:00:00Z",
                        "comment": "Older item filtered out",
                        "screenshots": [{"url": signed_url_1}],
                    },
                },
            ],
            "included": [
                {"type": "builds", "id": "b-180", "attributes": {"version": "180"}}
            ],
        }
        crash_response = {
            "data": [
                {
                    "id": "cr-1",
                    "attributes": {
                        "createdDate": "2026-12-12T09:00:00Z",
                        "comment": "Synthetic crash note",
                        "deviceModel": "iPhone17,1",
                        "osVersion": "26.2",
                    },
                    "relationships": {
                        "build": {"data": {"type": "builds", "id": "b-180"}}
                    },
                },
                {
                    "id": "cr-missing-log",
                    "attributes": {
                        "createdDate": "2026-12-12T09:05:00Z",
                    },
                },
            ],
            "included": [
                {"type": "builds", "id": "b-180", "attributes": {"version": "180"}}
            ],
        }

        def fake_api_get(path: str) -> dict:
            if "betaFeedbackScreenshotSubmissions" in path:
                return screenshot_response
            if "betaFeedbackCrashSubmissions?" in path:
                return crash_response
            if path.endswith("/cr-1/crashLog"):
                return {"data": {"attributes": {"logText": synthetic_crash_log(42)}}}
            if path.endswith("/cr-missing-log/crashLog"):
                raise tf.NotFoundError("HTTP 404")
            raise AssertionError(f"Unexpected API path: {path}")

        def fake_image_get(url: str) -> tuple[bytes, str | None]:
            if url == signed_url_1:
                return SYNTHETIC_PNG, "image/png"
            if url == signed_url_2:
                return SYNTHETIC_JPG, "image/jpeg"
            raise tf.DownloadError("HTTP 404")

        buf = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "shots"
            counts = tf.run_feedback(
                app_id="12345",
                limit=20,
                since=tf.parse_since("2026-12-12"),
                screenshots_dir=out_dir,
                api_get=fake_api_get,
                image_get=fake_image_get,
                out=buf,
            )
            saved = sorted(p.name for p in out_dir.iterdir())

        output = buf.getvalue()
        self.assertEqual(
            counts,
            {
                "screenshot_submissions": 1,
                "screenshot_files": 2,
                "crash_submissions": 2,
            },
        )
        self.assertEqual(saved, ["2026-12-12-1-1.png", "2026-12-12-1-2.jpg"])
        self.assertIn("build: 180", output)
        self.assertIn("Synthetic layout check", output)
        self.assertIn("2026-12-12-1-1.png, 2026-12-12-1-2.jpg", output)
        self.assertIn("screenshot 3: download failed (HTTP 404)", output)
        self.assertIn("no crash log: HTTP 404", output)
        self.assertIn("frame_41", output)
        self.assertNotIn("Older item filtered out", output)
        # Never leak signed URLs or tester email addresses into public workflow logs.
        self.assertNotIn("cdn.example.invalid", output)
        self.assertNotIn("secret-token", output)
        self.assertNotIn("tester@example.invalid", output)

    def test_404_list_endpoints_do_not_fail_run_and_create_no_folder(self):
        def fake_api_get(_path: str) -> dict:
            raise tf.NotFoundError("HTTP 404")

        buf = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "shots"
            counts = tf.run_feedback(
                app_id="12345",
                limit=5,
                since=None,
                screenshots_dir=out_dir,
                api_get=fake_api_get,
                image_get=lambda _u: (b"", None),
                out=buf,
            )
            self.assertFalse(out_dir.exists())

        self.assertEqual(
            counts,
            {
                "screenshot_submissions": 0,
                "screenshot_files": 0,
                "crash_submissions": 0,
            },
        )
        self.assertIn("HTTP 404", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
