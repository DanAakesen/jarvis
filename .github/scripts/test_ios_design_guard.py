import importlib.util
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).with_name("ios_design_guard.py")
SPEC = importlib.util.spec_from_file_location("ios_design_guard", MODULE_PATH)
guard = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(guard)


class DesignGuardTests(unittest.TestCase):
    def test_seeded_glass_violation_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text("Text(\"x\").glassEffect()\n", encoding="utf-8")
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["glassEffect"], 1)
            self.assertEqual(guard.compare(guard.scan(root), {}), [
                "apps/ios/Jarvis/Feature.swift: glassEffect count 1 exceeds baseline 0"
            ])

    def test_multiline_glass_violation_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text("Text(\"x\").glassEffect\n( .regular )\n", encoding="utf-8")
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["glassEffect"], 1)

    def test_seeded_button_style_violation_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text("struct PrivateStyle: ButtonStyle {}\n", encoding="utf-8")
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["ButtonStyle"], 1)

    def test_retired_page_metrics_vocabulary_stays_deleted(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text("let inset = JarvisPageHeaderMetrics.inset\n", encoding="utf-8")
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["JarvisPageHeaderMetrics"], 1)

    def test_seeded_layout_violations_fail(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text(
                "Text(\"x\").font(.system(\nsize: 16))\n"
                ".padding(.vertical,\n8)\n"
                ".frame(\nminHeight: 44)\n"
                "RoundedRectangle(cornerRadius: 12)\n",
                encoding="utf-8",
            )
            counts = guard.scan(root)["apps/ios/Jarvis/Feature.swift"]
            self.assertEqual(counts["fixedSystemFont"], 1)
            self.assertEqual(counts["numericPadding"], 1)
            self.assertEqual(counts["numericFrame"], 1)
            self.assertEqual(counts["numericCornerRadius"], 1)

    def test_annotated_exception_is_ignored(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text("Text(\"x\").glassEffect() // design-guard: allow glassEffect — shared transition\n", encoding="utf-8")
            self.assertEqual(guard.scan(root), {})

    def test_existing_count_cannot_increase(self):
        before = {"Feature.swift": {"ButtonStyle": 2}}
        self.assertEqual(guard.compare({"Feature.swift": {"ButtonStyle": 1}}, before), [])
        self.assertEqual(guard.compare({"Feature.swift": {"ButtonStyle": 3}}, before), [
            "Feature.swift: ButtonStyle count 3 exceeds baseline 2"
        ])


if __name__ == "__main__":
    unittest.main()
