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
    "JarvisComposerIconButton", "JarvisComposerMenuButton", "JarvisComposerTrailingButton", "JarvisComposerLights",
    "JarvisLiveIcon", "JarvisWaveform",
    "JarvisList", "JarvisForm", "JarvisScrollPageScaffold", "JarvisStateView",
    # The approved design's components (JarvisDesignComponents, JarvisCharts, JarvisAppShell).
    "JarvisChip", "JarvisCount", "JarvisStatusMark", "JarvisDelta", "JarvisFreshness", "JarvisNotSentMark",
    "JarvisField", "JarvisToggleStyle", "JarvisCheckMark", "JarvisSlider", "JarvisUnderlineTabs",
    "JarvisDesignButtonStyle", "JarvisPanel", "JarvisGroupHeading", "JarvisKpiTile", "JarvisSparkline",
    "JarvisBarChart", "JarvisTimeSeries", "JarvisLegend", "JarvisBulletMeter", "JarvisSplitBar", "JarvisHeatmap",
    "JarvisStackedBarChart", "JarvisProgressTrack", "JarvisSessionStrip", "JarvisRing", "JarvisDotWeek", "JarvisStatusTag",
    "JarvisToast", "JarvisEmptyState", "JarvisFailureNotice", "JarvisStatusBanner", "JarvisSkeletonLine",
    "JarvisTaskRow", "JarvisMessageBubble", "JarvisReply", "JarvisComposer", "JarvisThemePicker",
    "JarvisAppearanceRow", "JarvisStatusDot", "JarvisStatusStrip", "JarvisKeyValueRow", "JarvisShareBarRow",
    "JarvisInlineTag", "JarvisOpsOpenCard", "JarvisOpsRow", "JarvisOpsTable", "JarvisFeedbackPair",
    "JarvisFloatingBar", "JarvisFloatingBarTabs", "JarvisFloatingBarMenu", "JarvisSearchBar",
    "JarvisBottomNavigation",
    # Factory (ScreenPhoneFactory).
    "JarvisIconTile", "JarvisBreakdownRow", "JarvisStagePips", "JarvisListGroupHeader", "JarvisQueueFlow",
    # First run and the gate (JarvisDesignComponents).
    "JarvisBrandMark", "JarvisGateText", "JarvisLargeButton", "JarvisNote", "JarvisFaceTile", "JarvisPermissionList",
    "JarvisGatePage",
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


if __name__ == "__main__":
    unittest.main()
