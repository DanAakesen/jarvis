"""Keep the debug component gallery representative of the shared iPhone UI kit."""

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
GALLERY = ROOT / "apps/ios/Jarvis/JarvisComponentGallery.swift"

# Shared controls and recipes with visible UI. Internal renderers and style helpers are deliberately excluded.
VISIBLE_COMPONENTS = (
    "JarvisPageScaffold", "JarvisPageHeadline", "JarvisPageHeroCard", "JarvisHeroHeader",
    "JarvisSectionHeadline", "JarvisRowGroup", "JarvisPageStatGrid", "JarvisPageLoadingView", "JarvisProgressIndicator",
    "JarvisDashboardDisclosure", "JarvisIconButton", "JarvisCheckButton", "JarvisMenuButton",
    "JarvisLabelledButton", "JarvisRowButton", "JarvisEditableRow", "JarvisContentTileButton",
    "JarvisTileButton", "JarvisTabStrip", "JarvisSegmentedBar", "JarvisSearchField",
    "JarvisPeriodSelector", "JarvisHistoryPeriodSelector", "JarvisTextButton", "JarvisStatusPill",
    "JarvisLabelledMenu", "JarvisPanelGrabber", "JarvisSettingsSwitch", "JarvisShutterButton",
    "JarvisSheetConfirmButton", "JarvisSheetCloseButton", "JarvisOrb", "JarvisOrbButton",
    "JarvisComposerIconButton", "JarvisComposerMenuButton", "JarvisWaveform",
    "JarvisPageContainer", "JarvisStateView",
)


class ComponentGalleryTests(unittest.TestCase):
    def test_gallery_references_every_visible_shared_component(self):
        source = GALLERY.read_text(encoding="utf-8")
        missing = [name for name in VISIBLE_COMPONENTS if name not in source]
        self.assertEqual(missing, [], f"Missing from JarvisComponentGallery: {', '.join(missing)}")

    def test_gallery_exposes_profile_extremes_and_reset(self):
        source = GALLERY.read_text(encoding="utf-8")
        for identifier in (
            "gallery.themeProfile.compact",
            "gallery.themeProfile.spacious",
            "gallery.themeProfile.reset",
        ):
            with self.subTest(identifier=identifier):
                self.assertIn(identifier, source)
        self.assertIn("--theme-profile=compact", source)
        self.assertIn("--theme-profile=spacious", source)
        self.assertIn("--gallery-appearance=light", source)
        self.assertIn("--gallery-appearance=dark", source)
        self.assertIn("--gallery-reduce-transparency", source)
        self.assertIn("--gallery-accessibility-size", source)

    def test_gallery_has_list_and_form_page_previews_for_appearance_audits(self):
        gallery = GALLERY.read_text(encoding="utf-8")
        workflow = (ROOT / ".github" / "workflows" / "watch-build.yml").read_text(encoding="utf-8")
        for container in ("scroll", "list", "form"):
            with self.subTest(container=container):
                self.assertIn(f"--gallery-container={container}", gallery)
        self.assertIn("preview == .scroll", gallery)
        self.assertIn("preview == .list ? .list : .form", gallery)
        self.assertIn("--gallery-container=list", workflow)
        self.assertIn("--gallery-container=form", workflow)


if __name__ == "__main__":
    unittest.main()
