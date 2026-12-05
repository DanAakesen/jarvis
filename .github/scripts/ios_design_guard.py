#!/usr/bin/env python3
"""Ratchet screen-owned SwiftUI styling away from private design systems."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BASELINE = ROOT / ".github" / "scripts" / "ios_design_guard_baseline.json"
RULES = {
    "glassEffect": re.compile(r"\.glassEffect\s*\("),
    "ButtonStyle": re.compile(r"\b(?:struct|enum|class)\s+\w+\s*:\s*ButtonStyle\b"),
    "JarvisPageHeaderMetrics": re.compile(r"\bJarvisPageHeaderMetrics\b"),
}
CENTRAL_COMPONENTS = {
    "apps/ios/Jarvis/JarvisControls.swift",
    "apps/ios/Jarvis/JarvisDesignSystem.swift",
    "apps/ios/Packages/JarvisCore/Sources/JarvisCore/Settings/JarvisMaterialSurface.swift",
}


def scan(root: Path) -> dict[str, dict[str, int]]:
    result: dict[str, dict[str, int]] = {}
    source_root = root / "apps/ios"
    for path in sorted(source_root.rglob("*.swift")):
        relative = path.relative_to(root).as_posix()
        if relative in CENTRAL_COMPONENTS or "/Tests/" in relative:
            continue
        content = path.read_text(encoding="utf-8")
        lines = content.splitlines()
        file_counts = {}
        for rule, pattern in RULES.items():
            # Scan the full file so multiline Swift call formatting cannot bypass the ratchet.
            unexcepted = "\n".join(
                line for line in lines
                if not re.search(rf"design-guard:\s*allow\s+{re.escape(rule)}\s+[—-]\s+\S", line)
            )
            file_counts[rule] = len(pattern.findall(unexcepted))
        if any(file_counts.values()):
            result[relative] = file_counts
    return result


def compare(current: dict[str, dict[str, int]], baseline: dict[str, dict[str, int]]) -> list[str]:
    errors = []
    for file, rules in current.items():
        for rule, count in rules.items():
            allowed = baseline.get(file, {}).get(rule, 0)
            if count > allowed:
                errors.append(f"{file}: {rule} count {count} exceeds baseline {allowed}")
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE)
    parser.add_argument("--write-baseline", action="store_true", help="capture current counts")
    args = parser.parse_args(argv)
    current = scan(args.root)
    if args.write_baseline:
        args.baseline.write_text(json.dumps(current, indent=2) + "\n", encoding="utf-8")
        return 0
    baseline = json.loads(args.baseline.read_text(encoding="utf-8"))
    errors = compare(current, baseline)
    if errors:
        print("iOS design guard failed:", file=sys.stderr)
        print("\n".join(f"- {error}" for error in errors), file=sys.stderr)
        return 1
    print("iOS design guard passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
