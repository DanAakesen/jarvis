#!/usr/bin/env python3
"""Writes or checks apps/ios/Jarvis/JarvisViewTypeCatalog.swift (#2454).

The catalog lists the body type of every top-level, non-generic, non-private SwiftUI view in the iPhone app's own
sources. The simulator-only view type probe (JarvisViewTypeProbe.swift) resolves each one and fails the navigation UI
test when a body type nests deeper than the main thread's stack allows. A new view is covered once the catalog is
written again; `--check` (iOS CI, Linux job) fails while the committed catalog is out of date.

Usage: ios_view_type_catalog.py [--check]
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "apps" / "ios"
SOURCES = [APP / "Jarvis", APP / "Shared", APP / "WidgetPreviews"]
EXCLUDED = [APP / "Jarvis" / "Broadcast"]
CATALOG = APP / "Jarvis" / "JarvisViewTypeCatalog.swift"

# A top-level view declaration: no indentation, no private or fileprivate, no generic parameters.
DECLARATION = re.compile(r"^(?:@\w+(?:\([^)]*\))?\s+)*(?:internal\s+|public\s+)?(?:final\s+)?struct\s+(\w+)\s*:\s*([^{<]*)\{")


def view_types() -> list[str]:
    names: set[str] = set()
    for source in SOURCES:
        for path in sorted(source.rglob("*.swift")):
            if path == CATALOG or any(excluded in path.parents for excluded in EXCLUDED):
                continue
            depth = 0
            for line in path.read_text(encoding="utf-8").splitlines():
                stripped = line.strip()
                # Views inside conditional compilation are left out: the catalog must build in every configuration.
                if stripped.startswith("#if"):
                    depth += 1
                    continue
                if stripped.startswith("#endif"):
                    depth = max(0, depth - 1)
                    continue
                if depth:
                    continue
                match = DECLARATION.match(line)
                if match and re.search(r"(?<![\w.])View(?![\w])", match.group(2)):
                    names.add(match.group(1))
    return sorted(names)


def render(names: list[str]) -> str:
    lines = [
        "// Written by .github/scripts/ios_view_type_catalog.py; do not edit. iOS CI fails while it is out of date.",
        "#if targetEnvironment(simulator)",
        "import SwiftUI",
        "",
        "/// The body type of every top-level, non-generic view in the app, for `JarvisViewTypeProbe` (#2454).",
        "enum JarvisViewTypeCatalog {",
        "    static let bodies: [(name: String, body: () -> Any.Type)] = [",
    ]
    lines += [f'        ("{name}", {{ {name}.Body.self }}),' for name in names]
    lines += ["    ]", "}", "#endif", ""]
    return "\n".join(lines)


def main() -> int:
    expected = render(view_types())
    if "--check" in sys.argv[1:]:
        current = CATALOG.read_text(encoding="utf-8") if CATALOG.exists() else ""
        if current != expected:
            print(f"{CATALOG.relative_to(ROOT)} is out of date: run python3 .github/scripts/ios_view_type_catalog.py")
            return 1
        print(f"{CATALOG.relative_to(ROOT)} lists every view.")
        return 0
    CATALOG.write_text(expected, encoding="utf-8", newline="\n")
    print(f"Wrote {CATALOG.relative_to(ROOT)}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
