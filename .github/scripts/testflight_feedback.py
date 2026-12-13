"""Fetch TestFlight screenshot and crash feedback from the App Store Connect API."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import time
from typing import Any, Callable
import urllib.error
import urllib.parse
import urllib.request

API_BASE = "https://api.appstoreconnect.apple.com"
DEFAULT_APP_ID = "6828835965"
DEFAULT_LIMIT = 20
MAX_LIMIT = 200
MAX_JSON_BYTES = 10 * 1024 * 1024
MAX_IMAGE_BYTES = 25 * 1024 * 1024

DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DATE_PREFIX_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})")
CRASH_HEADER_RE = re.compile(
    r"^(Exception Type|Exception Codes|Termination|Triggered by Thread|"
    r"Crashed Thread|Version|Last Exception|Application Specific)"
)
CONTENT_TYPE_EXTENSIONS = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/heic": "heic",
    "image/heif": "heic",
    "image/webp": "webp",
    "image/gif": "gif",
}
ALLOWED_EXTENSIONS = frozenset({"png", "jpg", "heic", "webp", "gif"})


class ApiError(RuntimeError):
    """Sanitized App Store Connect API error (never includes URLs or tokens)."""


class NotFoundError(ApiError):
    """Raised when an App Store Connect resource returns HTTP 404."""


class DownloadError(RuntimeError):
    """Sanitized screenshot download error (never includes signed URLs)."""


def make_token(
    key_p8: str,
    key_id: str,
    issuer_id: str,
    now: int | None = None,
) -> str:
    import jwt

    issued_at = int(time.time()) if now is None else int(now)
    return jwt.encode(
        {
            "iss": issuer_id,
            "iat": issued_at,
            "exp": issued_at + 600,
            "aud": "appstoreconnect-v1",
        },
        key_p8,
        algorithm="ES256",
        headers={"kid": key_id},
    )


def parse_limit(raw: str | int | None) -> int:
    if raw is None:
        return DEFAULT_LIMIT
    text = str(raw).strip()
    if not text:
        return DEFAULT_LIMIT
    if not re.fullmatch(r"\d+", text):
        raise ValueError(f"limit must be an integer between 1 and {MAX_LIMIT}")
    value = int(text)
    if value < 1 or value > MAX_LIMIT:
        raise ValueError(f"limit must be an integer between 1 and {MAX_LIMIT}")
    return value


def parse_iso_datetime(value: str | None) -> datetime | None:
    if not value or not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def parse_since(raw: str | None) -> tuple[datetime, bool] | None:
    """Return (utc_cutoff, inclusive) or None when no filter is set."""
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return None
    if DATE_ONLY_RE.match(text):
        try:
            dt = datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError as err:
            raise ValueError("since must be an ISO date (YYYY-MM-DD) or ISO timestamp") from err
        return dt, True
    dt = parse_iso_datetime(text)
    if dt is None:
        raise ValueError("since must be an ISO date (YYYY-MM-DD) or ISO timestamp")
    return dt, False


def is_newer_than_since(
    created_date: str | None,
    since: tuple[datetime, bool] | None,
) -> bool:
    if since is None:
        return True
    created_dt = parse_iso_datetime(created_date)
    if created_dt is None:
        return True
    cutoff, inclusive = since
    return created_dt >= cutoff if inclusive else created_dt > cutoff


def build_versions_by_id(payload: dict[str, Any]) -> dict[str, str]:
    versions: dict[str, str] = {}
    included = payload.get("included")
    if not isinstance(included, list):
        return versions
    for item in included:
        if not isinstance(item, dict) or item.get("type") != "builds":
            continue
        build_id = item.get("id")
        attributes = item.get("attributes")
        if not build_id or not isinstance(attributes, dict):
            continue
        version = attributes.get("version")
        if version is not None and str(version).strip():
            versions[str(build_id)] = str(version).strip()
    return versions


def submission_build_number(
    submission: dict[str, Any],
    build_versions: dict[str, str],
) -> str:
    relationships = submission.get("relationships")
    if isinstance(relationships, dict):
        build_rel = relationships.get("build")
        if isinstance(build_rel, dict):
            data = build_rel.get("data")
            if isinstance(data, dict) and data.get("id"):
                version = build_versions.get(str(data["id"]))
                if version:
                    return version
    return "unknown"


def safe_date_prefix(created_date: str | None) -> str:
    dt = parse_iso_datetime(created_date)
    if dt is not None:
        return dt.strftime("%Y-%m-%d")
    if isinstance(created_date, str):
        match = DATE_PREFIX_RE.match(created_date.strip())
        if match:
            return match.group(1)
    return "unknown-date"


def detect_image_extension(
    content_type: str | None,
    data: bytes,
    url: str | None = None,
) -> str:
    if content_type:
        mime = content_type.split(";", 1)[0].strip().lower()
        if mime in CONTENT_TYPE_EXTENSIONS:
            return CONTENT_TYPE_EXTENSIONS[mime]

    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if len(data) >= 12 and data[4:8] == b"ftyp" and data[8:12] in (
        b"heic",
        b"heix",
        b"hevc",
        b"hevx",
        b"mif1",
        b"msf1",
    ):
        return "heic"

    if url:
        path = urllib.parse.urlsplit(url).path
        suffix = Path(path).suffix.lstrip(".").lower()
        if suffix == "jpeg":
            suffix = "jpg"
        if suffix in ALLOWED_EXTENSIONS:
            return suffix

    return "png"


def screenshot_filename(
    created_date: str | None,
    submission_index: int,
    image_index: int,
    content_type: str | None,
    data: bytes,
    url: str | None = None,
) -> str:
    date_part = safe_date_prefix(created_date)
    ext = detect_image_extension(content_type, data, url)
    return f"{date_part}-{submission_index}-{image_index}.{ext}"


def format_submission_header(
    attributes: dict[str, Any],
    build_number: str,
) -> str:
    created = attributes.get("createdDate") or "unknown"
    comment = attributes.get("comment")
    comment_text = comment if comment not in (None, "") else "(none)"
    device = attributes.get("deviceModel") or "unknown"
    os_version = attributes.get("osVersion") or "unknown"
    return (
        f"{created} | build: {build_number} | comment: {comment_text} "
        f"| device: {device} {os_version}"
    )


def format_crash_excerpt(log_text: str) -> list[str]:
    if not log_text:
        return []
    normalized = log_text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.splitlines()
    out = [line for line in lines[:60] if CRASH_HEADER_RE.match(line)]

    match = re.search(r"^Thread (\d+) Crashed\b", normalized, re.M)
    if match is None:
        match = re.search(r"Thread (\d+) Crashed", normalized)
    if match is not None:
        thread_num = match.group(1)
        block = re.search(
            rf"(^Thread {thread_num} Crashed.*?)(?:\n\n|\Z)",
            normalized,
            re.S | re.M,
        )
        if block is None:
            block = re.search(
                rf"(Thread {thread_num} Crashed.*?)(?:\n\n|\Z)",
                normalized,
                re.S,
            )
        if block is not None:
            out.extend(block.group(1).splitlines())
    return out


def asc_get(token: str, path: str, timeout: int = 60) -> dict[str, Any]:
    if not path.startswith("/"):
        raise ValueError("API path must start with '/'")
    req = urllib.request.Request(
        API_BASE + path,
        headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            raw = response.read(MAX_JSON_BYTES + 1)
    except urllib.error.HTTPError as err:
        if err.code == 404:
            raise NotFoundError("HTTP 404") from None
        raise ApiError(f"HTTP {err.code}") from None
    except urllib.error.URLError as err:
        raise ApiError(f"network error: {type(err.reason).__name__}") from None

    if len(raw) > MAX_JSON_BYTES:
        raise ApiError("API response exceeded size limit")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise ApiError(f"invalid JSON response: {type(err).__name__}") from None
    if not isinstance(data, dict):
        raise ApiError("unexpected API response shape")
    return data


def download_image(url: str, timeout: int = 60) -> tuple[bytes, str | None]:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or not parsed.netloc:
        raise DownloadError("invalid screenshot URL scheme")
    # Never send App Store Connect bearer tokens to pre-signed CDN URLs.
    req = urllib.request.Request(url)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            raw = response.read(MAX_IMAGE_BYTES + 1)
            content_type = response.headers.get("Content-Type")
    except urllib.error.HTTPError as err:
        raise DownloadError(f"HTTP {err.code}") from None
    except (urllib.error.URLError, OSError):
        raise DownloadError("network error") from None

    if len(raw) > MAX_IMAGE_BYTES:
        raise DownloadError("image exceeded size limit")
    return raw, content_type


def run_feedback(
    *,
    app_id: str,
    limit: int,
    since: tuple[datetime, bool] | None,
    screenshots_dir: Path,
    api_get: Callable[[str], dict[str, Any]],
    image_get: Callable[[str], tuple[bytes, str | None]],
    out=None,
) -> dict[str, int]:
    stream = sys.stdout if out is None else out
    query = urllib.parse.urlencode(
        {
            "limit": str(limit),
            "sort": "-createdDate",
            "include": "build",
            "fields[builds]": "version",
        }
    )

    screenshot_submissions = 0
    screenshot_files = 0
    print("=== TestFlight screenshot feedback ===", file=stream)
    try:
        screenshot_payload = api_get(
            f"/v1/apps/{app_id}/betaFeedbackScreenshotSubmissions?{query}"
        )
    except NotFoundError:
        print("No screenshot feedback endpoint or data found (HTTP 404).", file=stream)
        screenshot_payload = None

    if screenshot_payload is not None:
        builds = build_versions_by_id(screenshot_payload)
        raw_items = screenshot_payload.get("data")
        items = raw_items if isinstance(raw_items, list) else []
        filtered = [
            item
            for item in items
            if isinstance(item, dict)
            and is_newer_than_since(
                (item.get("attributes") or {}).get("createdDate")
                if isinstance(item.get("attributes"), dict)
                else None,
                since,
            )
        ]
        if not filtered:
            print("No screenshot submissions matched.", file=stream)

        for idx, submission in enumerate(filtered, start=1):
            screenshot_submissions += 1
            attrs = submission.get("attributes")
            attrs = attrs if isinstance(attrs, dict) else {}
            build_num = submission_build_number(submission, builds)
            print("=" * 70, file=stream)
            print(format_submission_header(attrs, build_num), file=stream)

            raw_shots = attrs.get("screenshots")
            shots = raw_shots if isinstance(raw_shots, list) else []
            saved_names: list[str] = []
            notes: list[str] = []
            for n, shot in enumerate(shots, start=1):
                if not isinstance(shot, dict) or not shot.get("url"):
                    notes.append(f"screenshot {n}: missing URL")
                    continue
                url = str(shot["url"])
                try:
                    img_bytes, content_type = image_get(url)
                except DownloadError as err:
                    notes.append(f"screenshot {n}: download failed ({err})")
                    continue
                name = screenshot_filename(
                    attrs.get("createdDate"),
                    idx,
                    n,
                    content_type,
                    img_bytes,
                    url,
                )
                screenshots_dir.mkdir(parents=True, exist_ok=True)
                (screenshots_dir / name).write_bytes(img_bytes)
                saved_names.append(name)
                screenshot_files += 1

            print(
                "screenshots:",
                ", ".join(saved_names) if saved_names else "none",
                file=stream,
            )
            for note in notes:
                print(note, file=stream)

    crash_submissions = 0
    print("=== TestFlight crash feedback ===", file=stream)
    try:
        crash_payload = api_get(
            f"/v1/apps/{app_id}/betaFeedbackCrashSubmissions?{query}"
        )
    except NotFoundError:
        print("No crash feedback endpoint or data found (HTTP 404).", file=stream)
        crash_payload = None

    if crash_payload is not None:
        builds = build_versions_by_id(crash_payload)
        raw_items = crash_payload.get("data")
        items = raw_items if isinstance(raw_items, list) else []
        filtered = [
            item
            for item in items
            if isinstance(item, dict)
            and is_newer_than_since(
                (item.get("attributes") or {}).get("createdDate")
                if isinstance(item.get("attributes"), dict)
                else None,
                since,
            )
        ]
        if not filtered:
            print("No crash submissions matched.", file=stream)

        for submission in filtered:
            crash_submissions += 1
            attrs = submission.get("attributes")
            attrs = attrs if isinstance(attrs, dict) else {}
            build_num = submission_build_number(submission, builds)
            print("=" * 70, file=stream)
            print(format_submission_header(attrs, build_num), file=stream)

            sub_id = submission.get("id")
            if not sub_id:
                print("no crash log: missing submission id", file=stream)
                continue
            try:
                log_payload = api_get(
                    f"/v1/betaFeedbackCrashSubmissions/{sub_id}/crashLog"
                )
            except ApiError as err:
                print(f"no crash log: {err}", file=stream)
                continue

            log_data = log_payload.get("data")
            log_attrs = (
                log_data.get("attributes") if isinstance(log_data, dict) else None
            )
            log_text = (
                log_attrs.get("logText") if isinstance(log_attrs, dict) else ""
            ) or ""
            for line in format_crash_excerpt(log_text):
                print(line, file=stream)

    print("=" * 70, file=stream)
    print(
        f"Summary: {screenshot_submissions} screenshot submission(s) "
        f"({screenshot_files} screenshot file(s) downloaded), "
        f"{crash_submissions} crash submission(s).",
        file=stream,
    )
    return {
        "screenshot_submissions": screenshot_submissions,
        "screenshot_files": screenshot_files,
        "crash_submissions": crash_submissions,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Fetch TestFlight screenshot and crash feedback."
    )
    parser.add_argument("--app-id", default=DEFAULT_APP_ID)
    parser.add_argument("--limit", default=os.environ.get("INPUT_LIMIT", ""))
    parser.add_argument("--since", default=os.environ.get("INPUT_SINCE", ""))
    parser.add_argument(
        "--screenshots-dir",
        default=os.environ.get("SCREENSHOTS_DIR", "testflight-feedback"),
    )
    parser.add_argument(
        "--github-output",
        default=os.environ.get("GITHUB_OUTPUT", ""),
    )
    args = parser.parse_args(argv)

    limit = parse_limit(args.limit)
    since = parse_since(args.since)

    for var in (
        "APP_STORE_CONNECT_KEY_P8",
        "APP_STORE_CONNECT_KEY_ID",
        "APP_STORE_CONNECT_ISSUER_ID",
    ):
        if not os.environ.get(var):
            print(f"Missing required environment variable: {var}", file=sys.stderr)
            return 1

    token = make_token(
        os.environ["APP_STORE_CONNECT_KEY_P8"],
        os.environ["APP_STORE_CONNECT_KEY_ID"],
        os.environ["APP_STORE_CONNECT_ISSUER_ID"],
    )

    counts = run_feedback(
        app_id=args.app_id,
        limit=limit,
        since=since,
        screenshots_dir=Path(args.screenshots_dir),
        api_get=lambda path: asc_get(token, path),
        image_get=download_image,
    )

    if args.github_output:
        with open(args.github_output, "a", encoding="utf-8") as fh:
            fh.write(f"screenshot_count={counts['screenshot_files']}\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
