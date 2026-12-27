import importlib.util
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).with_name("ios_design_guard.py")
SPEC = importlib.util.spec_from_file_location("ios_design_guard", MODULE_PATH)
guard = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(guard)


APP = Path(__file__).resolve().parents[2] / "apps/ios/Jarvis"


class DesignGuardTests(unittest.TestCase):
    def test_floating_panels_keep_the_shared_backdrop_ground(self):
        # A panel above the navigation that paints its own surface hides the personal backdrop.
        for name, start, ground in (
            ("JarvisControls.swift", "struct JarvisDockSurface", "JarvisFloatingFill("),
            ("JarvisControls.swift", "struct JarvisFloatingSurface", "JarvisFloatingFill("),
            ("JarvisControls.swift", "private struct JarvisSelectionRow", ".jarvisFloatingBackdrop("),
            ("JarvisDesignComponents.swift", "struct JarvisToast", "JarvisFloatingFill("),
            ("JarvisSearchResults.swift", "struct JarvisSearchResultsOverlay", "JarvisFloatingFill("),
            ("VoiceScreen.swift", "private var controls: some View", "JarvisFloatingFill("),
            ("WorkspacesView.swift", "private var searchField", ".jarvisFloatingBackdrop("),
            ("JarvisControls.swift", "struct JarvisTabStrip", ".jarvisFloatingBackdrop("),
            ("JarvisDesignComponents.swift", "struct JarvisPanelBackground", "JarvisFloatingFill("),
            ("JarvisDesignComponents.swift", "struct JarvisStatusBanner", "JarvisFloatingFill("),
            ("JarvisCalendarPage.swift", "private func draftsBanner", "isFloating: true"),
            ("JarvisDictateCapture.swift", "struct JarvisDictateStatus", "isFloating: true"),
            ("JarvisChatScreen.swift", "private func nowBar", "JarvisFloatingSurface("),
            # Over live video the ground stays plain: a wallpaper crop would cut a hole in the picture.
            ("JarvisDesignSystem.swift", "struct JarvisFloatingFill", "!floatsOverPicture"),
            # Over a backdrop the ground mixes like a card: surfaceRaised there washes the backdrop out.
            ("JarvisDesignSystem.swift", "struct JarvisFloatingFill",
             "(color ?? design.palette.surface).opacity(surfaceOpacity)"),
            ("VoiceControlViews.swift", "struct VoiceFooter", r".environment(\.jarvisFloatsOverPicture, isOnPicture)"),
            # Cards, menus, notices and dragged chips over content hide it, but follow the backdrop.
            ("JarvisControls.swift", "struct JarvisGlassBackground", "JarvisFloatingFill(shape: outline"),
            ("JarvisDesignSystem.swift", "func jarvisMenuSurface()", "JarvisFloatingFill("),
            ("JarvisComposerPlusMenu.swift", "struct JarvisComposerPlusMenu", ".jarvisMenuSurface()"),
            ("JarvisQuickActions.swift", "private var popoverContent", ".jarvisMenuSurface()"),
            ("VoiceControlViews.swift", "private struct VoiceAddButton", ".jarvisMenuSurface()"),
            ("JarvisAppShell.swift", "struct JarvisLiftedPage", "JarvisFloatingFill("),
            ("VoiceStageViews.swift", "struct VoiceMessageBox", "JarvisFloatingFill("),
            ("JarvisCalendarEditorView.swift", "struct JarvisCalendarEditorBox", "JarvisFloatingFill("),
            # In-page fills that the screen rule cannot see, because they sit in shared components or a variable.
            ("JarvisControls.swift", "private struct JarvisSelectionLens",
             "JarvisSurfaceStyle(color: palette.surfaceRaised)"),
            ("JarvisDesignComponents.swift", "struct JarvisStatusBanner",
             "JarvisSurfaceStyle(color: palette.surfaceRaised)"),
            ("JarvisTaskSwipe.swift", "private func button(", "JarvisSurfaceStyle(color: fill"),
        ):
            with self.subTest(panel=start):
                source = (APP / name).read_text(encoding="utf-8")
                body = source[source.index(start):]
                end = body.find("\n}\n")
                self.assertIn(ground, body[:end] if end >= 0 else body)

    def test_calendar_event_fills_let_the_backdrop_through(self):
        # A tinted event mixed with the opaque surface hides the personal backdrop.
        for name, start, ground in (
            ("JarvisCalendarAgenda.swift", "private func allDayChip", "JarvisSurfaceStyle("),
            ("JarvisCalendarChip.swift", "private func ground(", "JarvisSurfaceStyle("),
            ("JarvisCalendarChip.swift", "private func ground(", "JarvisFloatingFill(shape: shape, color: tinted)"),
        ):
            with self.subTest(fill=start, ground=ground):
                source = (APP / name).read_text(encoding="utf-8")
                body = source[source.index(start):]
                self.assertIn(ground, body[:body.index("\n    }\n")])

    def test_seeded_opaque_surface_fill_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text(
                "card.background(palette.surface, in: shape)\n"
                "shape.fill(design.palette.surfaceRaised)\n"
                "menu.presentationBackground(isOn ? design.palette.surfaceRaised : .clear)\n"
                ".background {\n    design.palette.page\n}\n",
                encoding="utf-8",
            )
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["opaqueSurfaceFill"], 4)
            file.write_text(
                "shape.fill(JarvisSurfaceStyle(color: palette.surface))\n"
                "shape.fill(design.palette.surfaceRaised.opacity(0.82))\n"
                "colour.mix(with: palette.surface, by: 0.5)\n"
                "design.palette.surfaceSunken // design-guard: allow opaqueSurfaceFill — live video\n",
                encoding="utf-8",
            )
            self.assertEqual(guard.scan(root), {})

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

    def test_seeded_literal_icon_violation_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text(
                'Image(systemName: "trash")\n'
                'Image(systemName: expanded ? "chevron.down" : "chevron.right")\n'
                'UIImage(systemName: "circle")\n',
                encoding="utf-8",
            )
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["literalIcon"], 3)

    def test_raw_text_tone_requires_a_named_role(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text('Text("x").foregroundStyle( .secondary )', encoding="utf-8")
            self.assertEqual(guard.compare(guard.scan(root), {}), [
                "apps/ios/Jarvis/Feature.swift: literalTextTone count 1 exceeds baseline 0"
            ])

    def test_raw_status_colors_require_semantic_roles(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text(
                'Text("x").foregroundStyle(.red)\n'
                'Text("y").foregroundStyle(isFailed ? Color.red : Color.secondary)\n'
                'ProgressView(value: value).tint(.green)\n',
                encoding="utf-8",
            )
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["rawStatusColor"], 2)

    def test_status_color_guard_is_zero_in_the_repository(self):
        counts = guard.scan(guard.ROOT)
        self.assertEqual(sum(rules.get("rawStatusColor", 0) for rules in counts.values()), 0)

    def test_sheet_and_state_recipes_block_new_private_implementations(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text('ContentUnavailableView("Empty").presentationDetents([.medium])', encoding="utf-8")
            self.assertEqual(guard.compare(guard.scan(root), {}), [
                "apps/ios/Jarvis/Feature.swift: sheetChrome count 1 exceeds baseline 0",
                "apps/ios/Jarvis/Feature.swift: unavailableState count 1 exceeds baseline 0",
            ])

    def test_raw_indeterminate_progress_uses_shared_recipe(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text(
                'ProgressView()\nProgressView("Loading")\nProgressView { Text("Loading") }\n'
                'ProgressView(value: progress)\nProgressView(\n    value: progress\n)\n',
                encoding="utf-8",
            )
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["rawLoadingIndicator"], 3)

    def test_shared_progress_indicator_owns_native_progress_view(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Packages/JarvisCore/Sources/JarvisCore/Theme/JarvisProgressIndicator.swift"
            file.parent.mkdir(parents=True)
            file.write_text("ProgressView()\n", encoding="utf-8")
            self.assertEqual(guard.scan(root), {})

    def test_native_list_and_form_belong_to_shared_recipes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            screens = root / "apps/ios/Jarvis"
            screens.mkdir(parents=True)
            (screens / "JarvisDesignSystem.swift").write_text("List {}\nForm {}", encoding="utf-8")
            (screens / "Feature.swift").write_text(
                "List\n{ Text(\"one\") }\nForm() {}\nJarvisList {}\nJarvisForm {}",
                encoding="utf-8",
            )
            self.assertEqual(guard.compare(guard.scan(root), {}), [
                "apps/ios/Jarvis/Feature.swift: nativeListForm count 2 exceeds baseline 0"
            ])

    def test_seeded_haptic_call_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text('SomeView().sensoryFeedback(.success, trigger: saved)\n', encoding="utf-8")
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["hapticCall"], 1)

    def test_seeded_animation_modifier_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text('Text("x")\n    .animation(.default, value: visible)\n', encoding="utf-8")
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["animationModifier"], 1)

    def test_seeded_with_animation_call_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text('withAnimation(.default) { value.toggle() }\n', encoding="utf-8")
            self.assertEqual(guard.scan(root)["apps/ios/Jarvis/Feature.swift"]["withAnimationCall"], 1)

    def test_system_text_styles_are_banned_on_every_iphone_screen(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            screens = root / "apps/ios/Jarvis"
            screens.mkdir(parents=True)
            (screens / "Feature.swift").write_text(
                "Text(a).font(.caption)\nText(b).font(.footnote.weight(.semibold))\n"
                "Text(c).font(flag ? .body : .headline)\nvar titleFont: Font = .subheadline\n"
                "Text(d).font(.system(.caption2, design: .monospaced))\n"
                "Text(e).font(JarvisFont.font(.caption))\nText(f).jarvisType(.caption)\n"
                "@ScaledMetric(relativeTo: .caption) var lane = 12\n",
                encoding="utf-8",
            )
            (screens / "JarvisHealthCards.swift").write_text("Text(a).font(.caption)\n", encoding="utf-8")
            counts = guard.scan(root)
            self.assertEqual(counts["apps/ios/Jarvis/Feature.swift"]["systemTextStyle"], 5)
            self.assertEqual(counts["apps/ios/Jarvis/JarvisHealthCards.swift"]["systemTextStyle"], 1)

    def test_system_text_style_guard_is_zero_in_the_repository(self):
        counts = guard.scan(guard.ROOT)
        self.assertEqual(
            {file: rules["systemTextStyle"] for file, rules in counts.items() if rules.get("systemTextStyle")}, {}
        )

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

    def test_numeric_frame_includes_fixed_and_ideal_dimensions(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text(
                "Text(\"x\").frame(width: token, height: 44)\n"
                "Text(\"x\").frame(width: 44, height: token)\n"
                "Text(\"x\").frame(idealWidth: 180, maxWidth: .infinity)\n"
                "Text(\"x\").frame(width: spec.width, height: spec.height)\n",
                encoding="utf-8",
            )
            self.assertEqual(guard.compare(guard.scan(root), {}), [
                "apps/ios/Jarvis/Feature.swift: numericFrame count 3 exceeds baseline 0"
            ])

    def test_annotated_exception_is_ignored(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "apps/ios/Jarvis/Feature.swift"
            file.parent.mkdir(parents=True)
            file.write_text("Text(\"x\").glassEffect() // design-guard: allow glassEffect — shared transition\n", encoding="utf-8")
            self.assertEqual(guard.scan(root), {})

    def test_settings_choices_never_scroll_sideways(self):
        # #2685: the segmented control's scrolling fallback showed only the first Backdrop choice.
        screens = guard.ROOT / "apps/ios/Jarvis"
        for file in screens.glob("JarvisSettings*.swift"):
            self.assertNotRegex(file.read_text(encoding="utf-8"), r"ScrollView\(\s*\.horizontal|JarvisTabStrip", file.name)
        rows = (screens / "JarvisSettingsRows.swift").read_text(encoding="utf-8")
        self.assertEqual(rows.count("JarvisSegmentedBar("), rows.count("stacksWhenNarrow: true"))

    def test_existing_count_cannot_increase(self):
        before = {"Feature.swift": {"ButtonStyle": 2}}
        self.assertEqual(guard.compare({"Feature.swift": {"ButtonStyle": 1}}, before), [])
        self.assertEqual(guard.compare({"Feature.swift": {"ButtonStyle": 3}}, before), [
            "Feature.swift: ButtonStyle count 3 exceeds baseline 2"
        ])


if __name__ == "__main__":
    unittest.main()
