#!/usr/bin/env python3
"""Fails when any iPhone or Watch icon is not the approved Jarvis logo (#2444).

Source mode checks every app icon set and logo image under apps/ios against the approved files in
.agents/skills/jarvis-design/reference/assets/logo, byte for byte. `--app <path to Jarvis.app>` also checks the
built app: its primary icon is `AppIcon` (the dark logo) and its alternate icons are exactly the named alternates.
"""
import hashlib
import json
import plistlib
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
IOS = ROOT / "apps/ios"
LOGO = ROOT / ".agents/skills/jarvis-design/reference/assets/logo"

# Icon set -> {file in the set: approved reference file}. AppIcon is the primary set; the others are alternates.
EXPECTED = {
    "Jarvis/Assets.xcassets/AppIcon.appiconset": {"JarvisAppIcon.png": "icon-dark-1024.png", "icon-tinted.png": "icon-tinted-1024.png"},
    "Jarvis/Assets.xcassets/OrbRed.appiconset": {"icon-red.png": "icon-red-1024.png"},
    "Jarvis/Assets.xcassets/OrbTeal.appiconset": {"JarvisAppIcon.png": "icon-dark-1024.png"},
    "Jarvis/Assets.xcassets/OrbBlue.appiconset": {"JarvisAppIcon.png": "icon-dark-1024.png"},
    "Watch/Assets.xcassets/AppIcon.appiconset": {"JarvisAppIcon.png": "icon-dark-1024.png"},
}
MARKS = {"mark-dark.png": "mark-on-dark-256.png", "mark-light.png": "mark-on-light-256.png"}
MARK_SETS = [
    "Jarvis/Assets.xcassets/JarvisMark.imageset",
    "Widgets/Assets.xcassets/JarvisMark.imageset",
    "VoiceActivity/Assets.xcassets/JarvisMark.imageset",
]
ALTERNATES = {"OrbRed", "OrbTeal", "OrbBlue"}


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check_files(errors: list[str]) -> None:
    for directory, files in EXPECTED.items():
        folder = IOS / directory
        present = {p.name for p in folder.iterdir() if p.name != "Contents.json"} if folder.is_dir() else set()
        if present != set(files):
            errors.append(f"{directory} holds {sorted(present)}, expected {sorted(files)}")
        for name, reference in files.items():
            if (folder / name).is_file() and digest(folder / name) != digest(LOGO / reference):
                errors.append(f"{directory}/{name} is not the approved logo ({reference})")
        contents = folder / "Contents.json"
        if not contents.is_file():
            errors.append(f"{directory}/Contents.json is missing")
            continue
        images = json.loads(contents.read_text())["images"]
        if {image.get("filename") for image in images} != set(files):
            errors.append(f"{directory}/Contents.json lists other files than {sorted(files)}")
    found = {str(p.parent.relative_to(IOS)).replace("\\", "/") for p in IOS.rglob("Contents.json") if p.parent.name.endswith(".appiconset")}
    for extra in sorted(found - set(EXPECTED)):
        errors.append(f"{extra} is an app icon set that is not approved")
    for directory in MARK_SETS:
        for name, reference in MARKS.items():
            path = IOS / directory / name
            if not path.is_file() or digest(path) != digest(LOGO / reference):
                errors.append(f"{directory}/{name} is not the approved mark ({reference})")


def check_project(errors: list[str]) -> None:
    text = (IOS / "project.yml").read_text()
    if len(re.findall(r"^\s+ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon$", text, re.M)) != 2:
        errors.append("project.yml: the iPhone and the Watch app must both use the AppIcon primary icon set")
    names = re.findall(r"^\s+ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES: (.+)$", text, re.M)
    if len(names) != 1 or set(names[0].split()) != ALTERNATES:
        errors.append(f"project.yml: alternate icon names must be exactly {sorted(ALTERNATES)}, found {names}")


def check_app(app: Path, errors: list[str]) -> None:
    info = plistlib.loads((app / "Info.plist").read_bytes())
    icons = info.get("CFBundleIcons", {})
    if icons.get("CFBundlePrimaryIcon", {}).get("CFBundleIconName") != "AppIcon":
        errors.append(f"{app.name}: primary icon is not AppIcon: {icons.get('CFBundlePrimaryIcon')}")
    alternates = set(icons.get("CFBundleAlternateIcons", {}))
    if alternates != ALTERNATES:
        errors.append(f"{app.name}: alternate icons are {sorted(alternates)}, expected {sorted(ALTERNATES)}")
    catalog = app / "Assets.car"
    if catalog.is_file():
        listing = json.loads(subprocess.check_output(["xcrun", "assetutil", "--info", str(catalog)]))
        kinds = sorted({(str(e.get("AssetType")), str(e.get("Name"))) for e in listing if isinstance(e, dict) and "Icon" in str(e.get("AssetType", ""))})
        print(f"{app.name}: icon entries in Assets.car (asset type, name): {kinds}")


def main() -> int:
    errors: list[str] = []
    check_files(errors)
    check_project(errors)
    if "--app" in sys.argv:
        check_app(Path(sys.argv[sys.argv.index("--app") + 1]), errors)
    for error in errors:
        print(f"::error::{error}")
    if not errors:
        print("Every iPhone and Watch icon is the approved Jarvis logo.")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
