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
    "fixedSystemFont": re.compile(r"\.font\s*\(\s*\.system\s*\(\s*size\s*:\s*-?\d+(?:\.\d+)?", re.DOTALL),
    "numericPadding": re.compile(r"\.padding\s*\(\s*(?:\.[A-Za-z]+\s*,\s*)?-?\d+(?:\.\d+)?", re.DOTALL),
    "numericFrame": re.compile(
        r"\.frame\s*\([^)]*?\b(?:width|height|(?:min|ideal|max)(?:Width|Height))\s*:\s*-?\d+(?:\.\d+)?",
        re.DOTALL,
    ),
    "numericCornerRadius": re.compile(r"\bcornerRadius\s*:\s*-?\d+(?:\.\d+)?"),
    "literalIcon": re.compile(r"(?<![A-Za-z])(?:UI)?Image\s*\(\s*systemName\s*:\s*[\w.$?:\s\"'-]*?\"[^\"]+\"", re.DOTALL),
    "sheetChrome": re.compile(r"\.presentation(?:Detents|DragIndicator|Background)\s*(?:\(|\{)"),
    "unavailableState": re.compile(r"\bContentUnavailableView\s*\("),
    "rawStatusColor": re.compile(
        r"\.(?:foregroundStyle|foregroundColor)\s*\([^)]*?(?:\bColor\s*\.\s*)?\.(?:red|orange|yellow|green)\b",
        re.DOTALL,
    ),
    "rawLoadingIndicator": re.compile(r"\bProgressView\s*(?:\((?!\s*value\s*:)|\{)"),
    "nativeListForm": re.compile(r"\b(?:List|Form)\s*(?:\(|\{)"),
    "literalTextTone": re.compile(r"\.foregroundStyle\s*\(\s*\.(?:primary|secondary|tertiary)\s*\)"),
    "hapticCall": re.compile(r"\.sensoryFeedback\s*\("),
    "animationModifier": re.compile(r"(?m)^\s*\.animation\s*\("),
    "withAnimationCall": re.compile(r"\bwithAnimation\s*\("),
    # A system text style (`.caption`, `.footnote`, `.headline` ...) as a font: off the Jarvis type scale and under its
    # 12 pt floor. iPhone text uses `JarvisFont.font(role)` or `.jarvisType(role)` (#2436).
    "systemTextStyle": re.compile(
        r"(?<!JarvisFont)\.font\s*\(\s*(?:[^()\n]*\?\s*)?\.(?:largeTitle|title|title2|title3|headline|subheadline|body|callout|footnote|caption|caption2)\b"
        r"|\bFont\s*=\s*\.(?:largeTitle|title|title2|title3|headline|subheadline|body|callout|footnote|caption|caption2)\b"
        r"|\.system\s*\(\s*\.(?:largeTitle|title|title2|title3|headline|subheadline|body|callout|footnote|caption|caption2)\b"
        r"|(?<![\w.])Font\s*\.\s*(?:largeTitle|title|title2|title3|headline|subheadline|body|callout|footnote|caption|caption2)\b"
    ),
}
# The Health screens keep their system text styles until the Health rebuild (#2448) replaces them; nothing else may.
SYSTEM_TEXT_STYLE_ALLOWED = {
    "apps/ios/Jarvis/JarvisHealthBodyChart.swift",
    "apps/ios/Jarvis/JarvisHealthCards.swift",
    "apps/ios/Jarvis/JarvisHealthDashboardSections.swift",
    "apps/ios/Jarvis/JarvisHealthHero.swift",
    "apps/ios/Jarvis/JarvisHealthKitSync.swift",
}
CENTRAL_COMPONENTS = {
    "apps/ios/Jarvis/JarvisAppShell.swift",
    "apps/ios/Jarvis/JarvisCharts.swift",
    "apps/ios/Jarvis/JarvisControls.swift",
    "apps/ios/Jarvis/JarvisDesignComponents.swift",
    "apps/ios/Jarvis/JarvisDesignSystem.swift",
    "apps/ios/Jarvis/JarvisPageHeader.swift",
    "apps/ios/Packages/JarvisCore/Sources/JarvisCore/Theme/JarvisDesignPalette.swift",
    "apps/ios/Packages/JarvisCore/Sources/JarvisCore/Theme/JarvisProgressIndicator.swift",
    "apps/ios/Packages/JarvisCore/Sources/JarvisCore/Theme/JarvisSwiftUITheme.swift",
}


def scan(root: Path) -> dict[str, dict[str, int]]:
    result: dict[str, dict[str, int]] = {}
    platform_root = root / "apps/ios"
    sources = sorted(platform_root.rglob("*.swift"))
    iphone_screens = root / "apps/ios/Jarvis"
    application_targets = {"Jarvis", "Watch", "Widgets", "WatchWidgets", "Shared", "VoiceActivity"}
    for path in sources:
        relative = path.relative_to(root).as_posix()
        if relative in CENTRAL_COMPONENTS or "/Tests/" in relative:
            continue
        content = path.read_text(encoding="utf-8")
        lines = content.splitlines()
        file_counts = {}
        for rule, pattern in RULES.items():
            if rule in {"sheetChrome", "unavailableState"} and (
                not path.is_relative_to(iphone_screens) or relative == "apps/ios/Jarvis/JarvisPageHeader.swift"
            ):
                continue
            if rule == "literalTextTone" and path.relative_to(platform_root).parts[0] not in application_targets:
                continue
            if rule == "nativeListForm" and not path.is_relative_to(iphone_screens):
                continue
            if rule == "systemTextStyle" and (
                not path.is_relative_to(iphone_screens) or relative in SYSTEM_TEXT_STYLE_ALLOWED
            ):
                continue
            if rule in {"fixedSystemFont", "numericPadding", "numericFrame", "numericCornerRadius"} and not path.is_relative_to(iphone_screens):
                continue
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
