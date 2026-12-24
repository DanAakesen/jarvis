import JarvisCore
import PhotosUI
import SwiftUI
import UIKit

/// Appearance. Theme, mode and the dials are applied on this iPhone as soon as they change and synced after a short
/// pause, through `JarvisNativeAppearance`. Nothing is written on open and nothing is written when a value does not
/// change. Themes follow the shared contract: the built-in themes, the owner's saved themes (`appearance.themes`) and
/// the selected one (`appearance.theme-id`); selecting a theme writes both colours and the look it carries in the
/// same save.
struct JarvisSettingsAppearancePage: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage(JarvisOpening.enabledKey) private var openingEnabled = true
    @AppStorage(JarvisNeuralEffects.motionEnabledKey) private var backgroundMotion = true

    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage
    let onFailure: (Error) -> Void

    private enum Notice: Equatable { case none, syncing, synced, phoneOnly, failed(String), refused(String) }

    /// The theme being created or edited in the box under the swatches. Nothing is written until Save.
    private struct ThemeDraft: Equatable {
        /// The saved or built-in id being edited; nil for a new theme.
        var id: String?
        var builtIn: JarvisThemeID?
        var name: String
        var primary: String
        var secondary: String
        /// An edited built-in has an entry in the list that Reset to original removes.
        var hasOverride = false
    }

    @State private var draft: [String: JarvisSettingsValue] = [:]
    /// Theme edits not yet handed to `JarvisNativeAppearance`. Themes are saved as edits, never as a whole list.
    @State private var draftThemes: [JarvisThemeOperation] = []
    @State private var editor: ThemeDraft?
    @State private var notice: Notice = .none
    @State private var savedAt: Date?
    @State private var editTask: Task<Void, Never>?
    @State private var syncTask: Task<Void, Never>?
    @State private var pickingBackdropPhoto = false
    @State private var pickedBackdropPhoto: PhotosPickerItem?
    @State private var backdropUpload: BackdropUpload = .idle
    @State private var backdropUploadTask: Task<Void, Never>?
    @State private var backdropCandidate: BackdropCandidate?
    private let startsNewTheme: Bool

    /// A picture upload is its own step: nothing about the saved backdrop changes until it has succeeded.
    private enum BackdropUpload: Equatable { case idle, reading, uploading, failed(String) }

    /// A chosen photo, ready to send and shown in a sample first. It is only on this phone until "Use this picture".
    private struct BackdropCandidate {
        let id = UUID()
        let data: Data
        let picture: JarvisBackdropPicture
    }

    /// The server defaults (`appearanceDefaults` in the shared contract).
    private enum Default {
        static let radius = 24
        static let glow = 1.0
        static let density = "cosy"
        static let motion = "full"
        static let mode = "system"
        static let background = "living-aurora"
    }

    init(model: JarvisSettingsSaveModel, language: JarvisAppLanguage, startsCustom: Bool = false,
         onFailure: @escaping (Error) -> Void) {
        self.model = model
        self.language = language
        self.onFailure = onFailure
        startsNewTheme = startsCustom
    }

    // MARK: Values

    private var source: JarvisSettingsResponse? { JarvisNativeAppearance.shared.editorResponse(model.response) }
    private var registry: JarvisSettingsValue? { source?.options["appearanceRegistry"] }
    private var canEdit: Bool { model.canEdit }

    private func value(_ key: String) -> JarvisSettingsValue? {
        let stored = draft[key] ?? source?.value(area: "appearance", key: key)
        if let stored, stored != .null { return stored }
        return source?.options["appearanceDefaults"]?[key] ?? registry?[key]?["default"]
    }

    private func percent(_ control: JarvisMaterialControl) -> Double {
        Double(value(control.rawValue)?.integerValue ?? control.defaultPercent)
    }

    private func optionTitle(_ value: String) -> String {
        jarvisSettingsOptionTitle(value, language: language).capitalized
    }

    private func pairs(_ values: [String]) -> [(value: String, title: String)] {
        values.map { (value: $0, title: optionTitle($0)) }
    }

    private var savedThemes: [JarvisSavedTheme] {
        JarvisThemeLibrary.applying(draftThemes, to: JarvisThemeLibrary.themes(value("themes")))
    }

    private var primaryHex: String {
        value("accent")?.stringValue.flatMap(JarvisRGBA.init(hex:))?.hex ?? JarvisThemeSelection.standard.primaryHex
    }

    private var secondaryHex: String {
        value("accent-secondary")?.stringValue.flatMap(JarvisRGBA.init(hex:))?.hex ?? JarvisThemeSelection.standard.secondaryHex
    }

    private var selectedThemeID: String? {
        JarvisThemeLibrary.selectedID(themeID: value("theme-id")?.stringValue, primary: primaryHex,
                                      secondary: secondaryHex, themes: savedThemes)
    }

    private var swatches: [JarvisThemeSwatch] {
        let themes = savedThemes
        let builtIns = JarvisThemeSwatch.builtIn.map { swatch in
            guard let edited = JarvisThemeLibrary.entry(swatch.id, in: themes), let hex = edited.primaryHex else { return swatch }
            return JarvisThemeSwatch(id: swatch.id, title: edited.name, hex: hex)
        }
        return builtIns + JarvisThemeLibrary.customThemes(themes).map {
            JarvisThemeSwatch(id: $0.id, title: $0.name, hex: $0.primaryHex)
        }
    }

    private var density: String {
        let stored = value("density")?.stringValue ?? Default.density
        return stored == "comfortable" ? "cosy" : stored
    }

    private func isUnsaved(_ keys: String...) -> Bool { keys.contains { draft[$0] != nil } }

    // MARK: Body

    var body: some View {
        JarvisSettingsPage(title: JarvisSettingsCopy.appearance, model: nil, onLeave: {
            backdropUploadTask?.cancel()
            flushEdits()
        }) {
            themePanel.jarvisTypeBoundary()
            modePanel
            dialsPanel
            switchesPanel
            backdropPanel.jarvisTypeBoundary()
            factoryPanel
            noticeLine
            resetPanel
        }
        .jarvisMotion(.fast, value: editor)
        .photosPicker(isPresented: $pickingBackdropPhoto, selection: $pickedBackdropPhoto, matching: .images)
        .onChange(of: pickedBackdropPhoto) { _, item in
            guard let item else { return }
            pickedBackdropPhoto = nil
            backdropUploadTask = Task { await readBackdropPhoto(item) }
        }
        .onAppear { if startsNewTheme, editor == nil { startNewTheme() } }
    }

    @ViewBuilder private var noticeLine: some View {
        HStack(spacing: theme.spacing.small) {
            switch notice {
            case .none: EmptyView()
            case .syncing: JarvisStatusMark(kind: .running, title: JarvisSettingsCopy.saving)
            case .synced:
                JarvisStatusMark(kind: .positive, title: "\(JarvisSettingsCopy.savedChange) \((savedAt ?? Date()).formatted(date: .omitted, time: .shortened))")
            case .phoneOnly:
                JarvisStatusMark(kind: .caution, title: JarvisSettingsCopy.savedOnPhone)
                retryButton
            case .failed(let message):
                JarvisStatusMark(kind: .critical, title: message)
                retryButton
            case .refused(let message):
                JarvisStatusMark(kind: .caution, title: message)
            }
            Spacer(minLength: 0)
        }
        .font(JarvisFont.font(size: 12))
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private var retryButton: some View {
        Button(JarvisSettingsCopy.retry) { scheduleSync(delay: false) }
            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
    }

    // MARK: Theme

    private var themePanel: some View {
        JarvisSettingsGroupPanel(title: "") {
            JarvisSettingsRow(title: JarvisSettingsCopy.theme,
                              isUnsaved: isUnsaved("accent", "accent-secondary", "theme-id", "themes"),
                              showsDivider: false) {
                JarvisThemePicker(
                    swatches: swatches,
                    selection: editor == nil || editor?.id != nil ? selectedThemeID : nil,
                    onSelect: { choose($0) },
                    onEdit: { edit($0) },
                    onAdd: { startNewTheme() },
                    isAdding: editor != nil && editor?.id == nil
                )
                .disabled(!canEdit)
            }
            if let current = editor {
                themeEditor(current)
                    .jarvisPadding(.horizontal, .medium)
                    .jarvisPadding(.bottom, .medium)
            } else if let id = selectedThemeID {
                HStack {
                    Spacer(minLength: 0)
                    Button(JarvisSettingsCopy.editTheme) { edit(id) }
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                        .disabled(!canEdit)
                        .accessibilityIdentifier("settings.appearance.theme.edit")
                }
                .jarvisPadding(.horizontal, .medium)
            }
        }
    }

    private func themeEditor(_ current: ThemeDraft) -> some View {
        let nameBinding = Binding(get: { editor?.name ?? "" }, set: { new in
            editor?.name = String(String.UnicodeScalarView(new.unicodeScalars.prefix(JarvisSavedTheme.maximumNameLength)))
        })
        let trimmed = JarvisSavedTheme.cleanName(current.name)
        let isFull = current.id == nil && current.builtIn == nil && savedThemes.count >= JarvisSavedTheme.maximumCount
        return JarvisSettingsInPlaceBox {
            JarvisField(label: JarvisSettingsCopy.themeName, text: nameBinding, placeholder: JarvisSettingsCopy.themeNamePlaceholder,
                        error: isFull ? JarvisSettingsCopy.themesFull : nil, identifier: "settings.appearance.theme.name")
                .jarvisPadding(.medium)
            editorColour(JarvisSettingsCopy.primary, hex: current.primary, key: "primary",
                         drawn: themeDrawn(current, primary: true)) { editor?.primary = $0 }
            editorColour(JarvisSettingsCopy.secondary, hex: current.secondary, key: "secondary",
                         drawn: themeDrawn(current, primary: false)) { editor?.secondary = $0 }
            Text(JarvisSettingsCopy.themeSavesLook)
                .jarvisType(.caption).foregroundStyle(design.palette.inkFaint)
                .fixedSize(horizontal: false, vertical: true)
                .jarvisPadding(.horizontal, .medium)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: theme.spacing.small) {
                    editorActions(current, saveDisabled: !canEdit || trimmed.isEmpty || isFull)
                    Spacer(minLength: 0)
                    editorCancel
                }
                JarvisFlowChips {
                    editorActions(current, saveDisabled: !canEdit || trimmed.isEmpty || isFull)
                    editorCancel
                }
            }
            .jarvisPadding(.medium)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings.appearance.theme.editor")
    }

    @ViewBuilder
    private func editorActions(_ current: ThemeDraft, saveDisabled: Bool) -> some View {
        Button(JarvisSettingsCopy.save) { saveTheme() }
            .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
            .disabled(saveDisabled)
            .accessibilityIdentifier("settings.appearance.theme.save")
        if current.id != nil, current.builtIn == nil {
            Button(JarvisSettingsCopy.delete) { deleteTheme() }
                .buttonStyle(JarvisDesignButtonStyle(.danger, isSmall: true))
                .disabled(!canEdit)
                .accessibilityIdentifier("settings.appearance.theme.delete")
        }
        if current.builtIn != nil, current.hasOverride {
            Button(JarvisSettingsCopy.resetToOriginal) { resetBuiltIn() }
                .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                .disabled(!canEdit)
                .accessibilityIdentifier("settings.appearance.theme.reset")
        }
    }

    private var editorCancel: some View {
        Button(JarvisSettingsCopy.cancel) { editor = nil }
            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
            .accessibilityIdentifier("settings.appearance.theme.cancel")
    }

    private func editorColour(_ title: String, hex: String, key: String,
                              drawn: @escaping (String) -> [JarvisSettingsColourPicker.Drawn],
                              onChange: @escaping (String) -> Void) -> some View {
        JarvisSettingsColourPicker(
            title: title, hex: hex, isDisabled: !canEdit, identifier: "settings.appearance.theme.\(key)", drawn: drawn
        ) { new, _ in onChange(new) }
        .jarvisPadding(.horizontal, .medium)
        .jarvisPadding(.bottom, .xSmall)
    }

    /// How an edited theme's colour is drawn in each mode. A designed theme with its own two colours is drawn as
    /// designed, so it has nothing to show.
    private func themeDrawn(_ current: ThemeDraft, primary isPrimary: Bool) -> (String) -> [JarvisSettingsColourPicker.Drawn] {
        { hex in
            let primary = isPrimary ? hex : current.primary
            let secondary = isPrimary ? current.secondary : hex
            if let pair = current.builtIn?.storedPair,
               primary.uppercased() == pair.primary, secondary.uppercased() == pair.secondary { return [] }
            let selection = JarvisThemeSelection(customPrimary: primary, secondary: secondary)
            return [JarvisThemeMode.dark, .light].map { mode in
                let colors = selection.colors(mode)
                return JarvisSettingsColourPicker.Drawn(mode: mode, hex: (isPrimary ? colors.accent : colors.accent2).hex)
            }
        }
    }

    // MARK: Mode, glow and density

    private var modePanel: some View {
        JarvisSettingsGroupPanel(title: "") {
            JarvisSettingsChoiceRow(
                title: JarvisSettingsCopy.mode,
                options: pairs(["dark", "light", "system"]),
                selection: value("theme")?.stringValue ?? Default.mode, isUnsaved: isUnsaved("theme"), isDisabled: !canEdit,
                showsDivider: false, identifier: "settings.appearance.theme"
            ) { change(["theme": .string($0)]) }
            JarvisSettingsChoiceRow(
                title: JarvisSettingsCopy.cardGlow,
                options: JarvisCardGlow.allCases.map { (value: $0.rawValue, title: $0.rawValue.capitalized) },
                selection: value("card-glow")?.stringValue ?? "primary", isUnsaved: isUnsaved("card-glow"),
                isDisabled: !canEdit, identifier: "settings.appearance.card-glow"
            ) { change(["card-glow": .string($0)]) }
            if value("card-glow")?.stringValue == "custom" {
                let glow = value("card-glow-color")?.stringValue
                JarvisSettingsColourPicker(
                    title: JarvisSettingsCopy.glowColour, hex: glow ?? JarvisThemeSelection.standard.primaryHex,
                    isUnset: glow == nil, isUnsaved: isUnsaved("card-glow-color"), isDisabled: !canEdit,
                    identifier: "settings.appearance.card-glow-color"
                ) { hex, delayed in change(["card-glow-color": .string(hex)], delayed: delayed) }
                .padding(.horizontal, theme.spacing.large)
                .overlay(alignment: .top) { JarvisDivider() }
            }
            JarvisSettingsChoiceRow(
                title: JarvisSettingsCopy.density,
                options: pairs(["compact", "cosy", "standard", "spacious"]),
                selection: density, isUnsaved: isUnsaved("density"),
                isDisabled: !canEdit, identifier: "settings.appearance.density"
            ) { change(["density": .string($0)]) }
        }
    }

    // MARK: Surfaces

    private var cornerSetting: Double { value("radius")?.numberValue ?? Double(Default.radius) }

    private var dialsPanel: some View {
        let cards = JarvisDesignTokens.Radius.card * cornerSetting / JarvisDesignTokens.Radius.referenceSetting
        return JarvisSettingsGroupPanel(title: JarvisSettingsCopy.dials) {
            JarvisSettingsSliderRow(
                title: JarvisSettingsCopy.corners,
                note: JarvisSettingsCopy.cornersNote(Int(cards.rounded())),
                value: cornerSetting,
                range: 0...JarvisDesignTokens.Radius.maximumSetting, step: 1, isUnsaved: isUnsaved("radius"),
                isDisabled: !canEdit, showsDivider: false,
                identifier: "settings.appearance.radius"
            ) { change(["radius": .integer(Int($0.rounded()))], delayed: true) }
            ForEach(JarvisMaterialControl.allCases, id: \.self) { control in
                JarvisSettingsSliderRow(
                    title: control.title, note: control.note, value: percent(control), range: 0...100, step: 1,
                    isUnsaved: isUnsaved(control.rawValue), isDisabled: !canEdit,
                    identifier: "settings.appearance.\(control.rawValue)"
                ) { change([control.rawValue: .integer(Int($0.rounded()))], delayed: true) }
            }
            JarvisSettingsSliderRow(
                title: JarvisSettingsCopy.glow, note: JarvisSettingsCopy.glowNote,
                value: (value("glow")?.numberValue ?? Default.glow) * 100, range: 0...100, step: 1,
                isUnsaved: isUnsaved("glow"), isDisabled: !canEdit, identifier: "settings.appearance.glow"
            ) { change(["glow": .number($0.rounded() / 100)], delayed: true) }
        }
    }

    // MARK: Motion and background

    private var switchesPanel: some View {
        JarvisSettingsGroupPanel(title: JarvisSettingsCopy.motion) {
            JarvisSettingsChoiceRow(
                title: JarvisSettingsCopy.motion, note: JarvisSettingsCopy.motionNote,
                options: pairs(["full", "calm", "reduced"]),
                selection: value("motion")?.stringValue ?? Default.motion, isUnsaved: isUnsaved("motion"), isDisabled: !canEdit,
                showsDivider: false, identifier: "settings.appearance.motion"
            ) { change(["motion": .string($0)]) }
            JarvisSettingsChoiceRow(
                title: JarvisSettingsCopy.background, note: JarvisSettingsCopy.backgroundNote,
                options: [(value: "living-aurora", title: JarvisSettingsCopy.backgroundLiving),
                          (value: "daylight-studio", title: JarvisSettingsCopy.backgroundStudio)],
                selection: value("background")?.stringValue ?? Default.background, isUnsaved: isUnsaved("background"),
                isDisabled: !canEdit, identifier: "settings.appearance.background"
            ) { change(["background": .string($0)]) }
            JarvisSettingsSwitchRow(
                title: JarvisSettingsCopy.backgroundMotion, note: JarvisSettingsCopy.backgroundMotionNote,
                isOn: Binding(get: { value("background-motion")?.booleanValue ?? backgroundMotion },
                              set: { change(["background-motion": .boolean($0)]) }),
                isUnsaved: isUnsaved("background-motion"),
                isDisabled: !canEdit || value("background")?.stringValue == "daylight-studio",
                identifier: "settings.appearance.background-motion"
            )
            JarvisSettingsSwitchRow(
                title: JarvisSettingsCopy.openingScreen, note: JarvisSettingsCopy.openingScreenNote,
                isOn: Binding(get: { value("opening-screen")?.booleanValue ?? openingEnabled },
                              set: { change(["opening-screen": .boolean($0)]) }),
                isUnsaved: isUnsaved("opening-screen"), isDisabled: !canEdit,
                identifier: "settings.appearance.opening-screen"
            )
        }
    }

    // MARK: Backdrop

    private var backdropChoice: String { value("backdrop")?.stringValue ?? "dots" }
    private var savedBackdropPicture: String? {
        value("backdrop-image")?.stringValue.flatMap { JarvisBackdropRules.isRevision($0) ? $0 : nil }
    }
    private var themeMode: JarvisThemeMode { colorScheme == .dark ? .dark : .light }

    /// Older servers do not know the backdrop: the controls stay off until the registry lists it.
    private var canEditBackdrop: Bool { canEdit && registry?["backdrop"] != nil }
    /// Only a registry that has been read and does not list the backdrop is an older server; before that the controls
    /// are off without a reason, as every other control is.
    private var serverLacksBackdrop: Bool { registry != nil && registry?["backdrop"] == nil }

    private var backdropColour: String {
        if let hex = value("backdrop-color")?.stringValue, JarvisBackdropRules.isColor(hex) { return hex.uppercased() }
        return themeMode == .dark ? "#2A2523" : "#EAE4DF"
    }

    private var backdropFailure: String? {
        if case .failed(let message) = backdropUpload { return message }
        return nil
    }

    /// The colour as it is drawn when it would make the text hard to read, so the owner sees why it looks different.
    private var backdropAdjustment: String? {
        guard let shown = JarvisBackdropRules.readableColor(backdropColour, mode: themeMode), shown != backdropColour else { return nil }
        return JarvisSettingsCopy.backdropShownAs(shown)
    }

    private func backdropDrawn(_ hex: String) -> [JarvisSettingsColourPicker.Drawn] {
        var drawn: [JarvisSettingsColourPicker.Drawn] = []
        for mode in [JarvisThemeMode.dark, .light] {
            if let shown = JarvisBackdropRules.readableColor(hex, mode: mode) { drawn.append(.init(mode: mode, hex: shown)) }
        }
        return drawn
    }

    private var backdropPanel: some View {
        let isUploading = backdropUpload == .uploading
        let isBusy = isUploading || backdropUpload == .reading
        let isLost = savedBackdropPicture.map { JarvisBackdropPictures.shared.unavailable == $0 } ?? false
        return JarvisSettingsGroupPanel(title: "") {
            JarvisSettingsChoiceRow(
                title: JarvisSettingsCopy.backdrop,
                note: serverLacksBackdrop ? JarvisSettingsCopy.backdropServerLacks : JarvisSettingsCopy.backdropNote,
                options: [(value: "dots", title: JarvisSettingsCopy.backdropDots),
                          (value: "color", title: JarvisSettingsCopy.backdropColourChoice),
                          (value: "image", title: JarvisSettingsCopy.backdropPicture)],
                selection: backdropCandidate == nil ? backdropChoice : "image",
                isUnsaved: isUnsaved("backdrop", "backdrop-color", "backdrop-image"),
                isDisabled: !canEditBackdrop || isBusy, showsDivider: false,
                identifier: "settings.appearance.backdrop"
            ) { chooseBackdrop($0) }
            if backdropChoice == "color" && backdropCandidate == nil {
                JarvisSettingsColourPicker(
                    title: JarvisSettingsCopy.backdropColour, hex: backdropColour,
                    isUnset: value("backdrop-color") == nil, note: backdropAdjustment,
                    isUnsaved: isUnsaved("backdrop-color"), isDisabled: !canEditBackdrop,
                    identifier: "settings.appearance.backdrop-color", drawn: backdropDrawn
                ) { hex, delayed in change(["backdrop-color": .string(hex)], delayed: delayed) }
                .padding(.horizontal, theme.spacing.large)
                .overlay(alignment: .top) { JarvisDivider() }
            }
            if let candidate = backdropCandidate {
                JarvisSettingsRow(
                    title: JarvisSettingsCopy.backdropCandidate,
                    note: isUploading ? JarvisSettingsCopy.backdropUploading : JarvisSettingsCopy.backdropCandidateNote,
                    error: backdropFailure
                ) {
                    JarvisFlowChips {
                        JarvisLabelledButton(
                            title: JarvisSettingsCopy.backdropUse, identifier: "settings.appearance.backdrop.use",
                            isBusy: isUploading, isDisabled: !canEditBackdrop, isCompact: true, role: .primary
                        ) { useBackdropCandidate() }
                        JarvisLabelledButton(
                            title: JarvisSettingsCopy.backdropCancel, identifier: "settings.appearance.backdrop.cancel",
                            isDisabled: isUploading, isCompact: true, role: .ghost
                        ) { cancelBackdropCandidate() }
                    }
                }
                backdropSampleRow(candidate.picture)
            } else if backdropChoice == "image" || savedBackdropPicture != nil || backdropUpload != .idle {
                JarvisSettingsRow(
                    title: JarvisSettingsCopy.backdropPicture,
                    note: backdropUpload == .reading ? JarvisSettingsCopy.backdropReading
                        : isLost ? JarvisSettingsCopy.backdropNotLoaded : JarvisSettingsCopy.backdropPictureNote,
                    isUnsaved: isUnsaved("backdrop-image"), error: backdropFailure
                ) {
                    JarvisFlowChips {
                        JarvisLabelledButton(
                            title: savedBackdropPicture == nil ? JarvisSettingsCopy.backdropChoose : JarvisSettingsCopy.backdropReplace,
                            systemImage: "photo", identifier: "settings.appearance.backdrop.choose",
                            isBusy: isBusy, isDisabled: !canEditBackdrop, isCompact: true
                        ) { pickingBackdropPhoto = true }
                        if savedBackdropPicture != nil {
                            JarvisLabelledButton(
                                title: JarvisSettingsCopy.backdropRemove, identifier: "settings.appearance.backdrop.remove",
                                isDisabled: !canEditBackdrop || isBusy, isCompact: true, role: .ghost
                            ) { removeBackdropPicture() }
                        }
                    }
                }
            }
        }
    }

    /// Text as it will look on the picture, with the layer the picture gets in the real page. It is the owner's check
    /// before the picture is uploaded and saved.
    private func backdropSampleRow(_ picture: JarvisBackdropPicture) -> some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(JarvisSettingsCopy.backdropSample)
                    .font(JarvisFont.font(size: 14, weight: .medium)).foregroundStyle(palette.ink)
                Text(JarvisSettingsCopy.backdropSampleNote)
                    .font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkMuted)
            }
            .fixedSize(horizontal: false, vertical: true)
            JarvisBackdropPictureView(picture: picture, mode: themeMode, scrim: JarvisBackdropRules.scrimOpacity(mode: themeMode))
                .background(palette.page) // design-guard: allow opaqueSurfaceFill — preview of the chosen picture itself
                .frame(maxWidth: .infinity, minHeight: JarvisSettingsLayout.backdropSample, maxHeight: JarvisSettingsLayout.backdropSample)
                .overlay(alignment: .topLeading) {
                    VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                        Text(JarvisSettingsCopy.backdropSampleHeading)
                            .font(JarvisFont.font(size: 14, weight: .semibold)).foregroundStyle(palette.ink)
                        Text(JarvisSettingsCopy.backdropSampleSecondary)
                            .font(JarvisFont.font(size: 13)).foregroundStyle(palette.inkMuted)
                        Text(JarvisSettingsCopy.backdropSampleQuiet)
                            .font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
                    }
                    .padding(theme.spacing.medium)
                }
                .clipShape(shape)
                .overlay { shape.strokeBorder(palette.line, lineWidth: 1) }
                .accessibilityHidden(true)
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .top) { JarvisDivider() }
        .accessibilityElement(children: .contain)
    }

    private func chooseBackdrop(_ mode: String) {
        guard canEditBackdrop, backdropUpload != .uploading, backdropUpload != .reading else { return }
        if backdropCandidate != nil {
            // The sample is not saved; choosing another kind drops it, and "Picture" keeps it.
            guard mode != "image" else { return }
            cancelBackdropCandidate()
            if mode == backdropChoice { return }
        } else if mode == backdropChoice {
            return
        }
        switch mode {
        case "color":
            change(["backdrop": .string("color"), "backdrop-color": .string(backdropColour)])
        case "image":
            // A picture is chosen first and saved with the choice; until it is uploaded the saved backdrop stays.
            if savedBackdropPicture == nil { pickingBackdropPhoto = true } else { change(["backdrop": .string("image")]) }
        default:
            change(["backdrop": .string("dots")])
        }
    }

    private func removeBackdropPicture() {
        guard canEditBackdrop, savedBackdropPicture != nil else { return }
        var fields: [String: JarvisSettingsValue] = ["backdrop-image": .null]
        if backdropChoice == "image" { fields["backdrop"] = .string("dots") }
        backdropUpload = .idle
        change(fields)
    }

    /// Reads the chosen photo and shows it in the sample. Nothing is sent and nothing saved: the saved backdrop stays.
    private func readBackdropPhoto(_ item: PhotosPickerItem) async {
        backdropUpload = .reading
        guard let raw = try? await item.loadTransferable(type: Data.self),
              let data = await JarvisBackdropPhoto.prepared(raw),
              let image = UIImage(data: data) else {
            if !Task.isCancelled { backdropUpload = .failed(JarvisSettingsCopy.backdropUnreadable) }
            return
        }
        if Task.isCancelled { return }
        backdropCandidate = BackdropCandidate(data: data, picture: JarvisBackdropPicture(image))
        backdropUpload = .idle
    }

    private func cancelBackdropCandidate() {
        backdropUploadTask?.cancel()
        backdropCandidate = nil
        backdropUpload = .idle
    }

    private func useBackdropCandidate() {
        guard canEditBackdrop, backdropUpload == .idle || backdropFailure != nil, let candidate = backdropCandidate else { return }
        backdropUploadTask = Task { await uploadBackdrop(candidate) }
    }

    /// Uploads the sampled photo and only then saves it as the backdrop. Any failure leaves the saved choice untouched
    /// and the photo in the sample, so the owner can try again.
    private func uploadBackdrop(_ candidate: BackdropCandidate) async {
        guard let client = model.client else {
            backdropUpload = .failed(JarvisSettingsCopy.backdropOffline)
            return
        }
        backdropUpload = .uploading
        do {
            let uploaded = try await client.uploadBackdropPicture(candidate.data)
            try Task.checkCancellation()
            guard JarvisBackdropPictures.shared.store(revision: uploaded.revision, data: candidate.data) else {
                backdropUpload = .failed(JarvisSettingsCopy.backdropUnreadable)
                return
            }
            backdropUpload = .idle
            backdropCandidate = nil
            change(["backdrop-image": .string(uploaded.revision), "backdrop": .string("image")])
        } catch is CancellationError {
            backdropUpload = .idle
        } catch JarvisBackdropError.refused(let sentence) {
            backdropUpload = .failed(sentence)
        } catch let failure as JarvisSettingsClientError where [.offline, .timedOut, .unavailable].contains(failure) {
            backdropUpload = .failed(JarvisSettingsCopy.backdropOffline)
        } catch {
            backdropUpload = .failed(JarvisSettingsCopy.backdropFailed)
        }
    }

    // MARK: Factory colours

    /// Older servers do not know the five colours: the pickers stay off until the registry lists them.
    private var serverHasFactoryColours: Bool {
        JarvisFactoryColorRole.allCases.allSatisfy { registry?[$0.settingKey] != nil }
    }

    private var factoryColours: JarvisFactoryColors {
        JarvisFactoryColors(values: JarvisFactoryColorRole.allCases.reduce(into: [:]) { result, role in
            result[role.settingKey] = value(role.settingKey)
        })
    }

    private var factoryPanel: some View {
        JarvisSettingsFactoryColoursPanel(
            colours: factoryColours,
            canEdit: canEdit && serverHasFactoryColours,
            serverLacksColours: registry != nil && !serverHasFactoryColours,
            unsavedKeys: Set(draft.keys),
            onChange: { change($0, delayed: $1) }
        )
    }

    // MARK: Reset

    /// The server defaults for every look and motion value, and the default theme.
    private var resetFields: [String: JarvisSettingsValue] {
        var fields: [String: JarvisSettingsValue] = [:]
        for control in JarvisMaterialControl.allCases { fields[control.rawValue] = .integer(control.defaultPercent) }
        fields["radius"] = .integer(Default.radius)
        fields["card-glow"] = .string("primary")
        fields["glow"] = .number(Default.glow)
        fields["density"] = .string(Default.density)
        fields["motion"] = .string(Default.motion)
        fields["background"] = .string(Default.background)
        fields["theme-id"] = .null
        // Back to the dotted page; the stored picture stays, so choosing it again needs no new upload.
        if registry?["backdrop"] != nil {
            fields["backdrop"] = .string("dots")
            fields["backdrop-color"] = .null
        }
        if serverHasFactoryColours { fields.merge(JarvisFactoryColors.resetFields) { _, new in new } }
        if let pair = JarvisThemeID.orange.storedPair {
            fields["accent"] = .string(pair.primary)
            fields["accent-secondary"] = .string(pair.secondary)
        }
        return fields
    }

    private var resetPanel: some View {
        // Factory colours are compared as shown: a server may answer an unchosen one with its default hex.
        let differs = (serverHasFactoryColours && factoryColours != .standard) || resetFields.contains {
            JarvisFactoryColors.resetFields[$0.key] == nil
                && !Self.same(draft[$0.key] ?? source?.value(area: "appearance", key: $0.key) ?? value($0.key), $0.value)
        }
        return JarvisLabelledButton(
            title: JarvisSettingsCopy.resetAppearance, systemImage: "arrow.counterclockwise",
            identifier: "settings.appearance.reset", isDisabled: !canEdit || !differs, isFullWidth: true
        ) {
            editor = nil
            change(resetFields)
        }
    }

    // MARK: Themes

    /// The look a saved theme keeps besides its two colours: glow, finish, corners and background.
    private var currentLook: [String: JarvisSettingsValue] {
        var values: [String: JarvisSettingsValue] = [:]
        for key in ["card-glow", "card-glow-color", "gradient", "frost", "glass", "glow", "radius", "background"] {
            if let stored = value(key), stored != .null { values[key] = stored }
        }
        if values["card-glow"]?.stringValue != "custom" { values["card-glow-color"] = nil }
        return values
    }

    private func choose(_ id: String) {
        guard canEdit, let fields = JarvisThemeLibrary.selectionFields(id, themes: savedThemes) else { return }
        editor = nil
        change(fields)
    }

    private func edit(_ id: String) {
        guard canEdit else { return }
        let themes = savedThemes
        let saved = JarvisThemeLibrary.entry(id, in: themes)
        let builtIn = JarvisThemeLibrary.builtIn(id)
        let pair = builtIn?.storedPair
        editor = ThemeDraft(
            id: saved?.id ?? builtIn?.rawValue ?? id, builtIn: builtIn,
            name: saved?.name ?? builtIn?.title ?? "",
            primary: saved?.primaryHex ?? pair?.primary ?? primaryHex,
            secondary: saved?.secondaryHex ?? pair?.secondary ?? secondaryHex,
            hasOverride: builtIn != nil && saved != nil
        )
    }

    private func startNewTheme() {
        guard canEdit else { return }
        editor = ThemeDraft(id: nil, builtIn: nil, name: "", primary: primaryHex, secondary: secondaryHex)
    }

    private func saveTheme() {
        guard canEdit, let current = editor,
              let primary = JarvisRGBA(hex: current.primary)?.hex, let secondary = JarvisRGBA(hex: current.secondary)?.hex
        else { return }
        let themes = savedThemes
        var values = currentLook
        values["accent"] = .string(primary)
        values["accent-secondary"] = .string(secondary)
        let id = current.id ?? JarvisThemeLibrary.newID(existing: themes)
        let saved = JarvisSavedTheme(id: id, name: current.name, values: values)
        guard let list = JarvisThemeLibrary.saving(saved, in: themes),
              let fields = JarvisThemeLibrary.selectionFields(id, themes: list) else {
            notice = .failed(JarvisSettingsCopy.themesFull)
            return
        }
        editor = nil
        change(fields, themes: [.upsert(saved)])
    }

    private func deleteTheme() {
        guard canEdit, let id = editor?.id else { return }
        let list = JarvisThemeLibrary.removing(id, from: savedThemes)
        var fields: [String: JarvisSettingsValue] = [:]
        if selectedThemeID?.lowercased() == id.lowercased(),
           let fallback = JarvisThemeLibrary.selectionFields(JarvisThemeID.orange.rawValue, themes: list) {
            fields = fallback
        }
        editor = nil
        change(fields, themes: [.remove(id)])
    }

    private func resetBuiltIn() {
        guard canEdit, let builtIn = editor?.builtIn else { return }
        let list = JarvisThemeLibrary.removing(builtIn.rawValue, from: savedThemes)
        var fields: [String: JarvisSettingsValue] = [:]
        if selectedThemeID == builtIn.rawValue, let original = JarvisThemeLibrary.selectionFields(builtIn.rawValue, themes: list) {
            fields = original
        }
        editor = nil
        change(fields, themes: [.remove(builtIn.rawValue)])
    }

    // MARK: Changing

    private static func same(_ left: JarvisSettingsValue?, _ right: JarvisSettingsValue?) -> Bool {
        if let a = left?.numberValue, let b = right?.numberValue { return a == b }
        return (left ?? .null) == (right ?? .null)
    }

    private func change(_ fields: [String: JarvisSettingsValue], themes operations: [JarvisThemeOperation] = [],
                        delayed: Bool = false) {
        guard canEdit else { return }
        let changed = fields.filter { !Self.same(draft[$0.key] ?? source?.value(area: "appearance", key: $0.key), $0.value) }
        guard !changed.isEmpty || !operations.isEmpty else { return }
        draft.merge(changed) { _, new in new }
        draftThemes.append(contentsOf: operations)
        editTask?.cancel()
        editTask = Task {
            if delayed {
                try? await Task.sleep(for: .milliseconds(250))
                if Task.isCancelled { return }
            }
            flushEdits()
        }
    }

    private func flushEdits() {
        editTask?.cancel()
        let fields = draft
        let operations = draftThemes
        guard !fields.isEmpty || !operations.isEmpty else { return }
        do {
            try JarvisNativeAppearance.shared.edit(fields, themes: operations, base: model.response)
            draft = draft.filter { fields[$0.key] != $0.value }
            draftThemes.removeFirst(min(operations.count, draftThemes.count))
            scheduleSync(delay: true)
        } catch {
            draft = draft.filter { fields[$0.key] != $0.value }
            draftThemes.removeFirst(min(operations.count, draftThemes.count))
            notice = .failed(JarvisSettingsCopy.saveFailedRestored)
            onFailure(error)
        }
    }

    private func scheduleSync(delay: Bool) {
        syncTask?.cancel()
        notice = .syncing
        syncTask = Task {
            if delay {
                try? await Task.sleep(for: .milliseconds(600))
                if Task.isCancelled { return }
            }
            await sync()
        }
    }

    private func sync() async {
        guard let client = model.client else {
            notice = .phoneOnly
            return
        }
        do {
            try await JarvisNativeAppearance.shared.sync(client)
            savedAt = Date()
            notice = .synced
            await JarvisNativeAppearance.shared.syncBackdropPicture(client)
        } catch let failure as JarvisSettingsClientError where [.offline, .timedOut, .unavailable].contains(failure) {
            notice = .phoneOnly
        } catch let refusal as JarvisAppearanceRefusal {
            // The refused change was dropped and the saved values are shown again; later changes save as usual.
            notice = .refused(refusal.selectedTheme ? JarvisSettingsCopy.themeGone
                : refusal.savedThemes ? JarvisSettingsCopy.themeNotSaved : JarvisSettingsCopy.changeRefused)
        } catch {
            notice = .failed(JarvisSettingsCopy.notSyncedKept)
            onFailure(error)
        }
    }
}

private extension JarvisMaterialControl {
    var title: String {
        switch self {
        case .gradient: JarvisSettingsCopy.gradient
        case .frost: JarvisSettingsCopy.frost
        case .glass: JarvisSettingsCopy.glass
        }
    }

    var note: String {
        switch self {
        case .gradient: JarvisSettingsCopy.gradientNote
        case .frost: JarvisSettingsCopy.frostNote
        case .glass: JarvisSettingsCopy.glassNote
        }
    }
}

/// The five Factory colours. A view of its own keeps the Appearance page's body type under the size limit (#2454).
/// The page owns the values and saving; this view only shows them and reports changes.
struct JarvisSettingsFactoryColoursPanel: View {
    @Environment(\.jarvisTheme) private var theme

    let colours: JarvisFactoryColors
    let canEdit: Bool
    let serverLacksColours: Bool
    let unsavedKeys: Set<String>
    /// `delayed` is true for a released slider.
    let onChange: (_ fields: [String: JarvisSettingsValue], _ delayed: Bool) -> Void

    var body: some View {
        JarvisSettingsGroupPanel(title: JarvisSettingsCopy.factoryColours) {
            if serverLacksColours {
                JarvisSettingsReadOnlyLine(text: JarvisSettingsCopy.factoryColoursServerLacks, showsDivider: false)
            }
            ForEach(JarvisFactoryColorRole.allCases, id: \.self) { role in
                row(role)
            }
            HStack {
                Spacer(minLength: 0)
                JarvisLabelledButton(
                    title: JarvisSettingsCopy.factoryColoursReset, systemImage: "arrow.counterclockwise",
                    identifier: "settings.appearance.factory.reset", isDisabled: !canEdit || colours == .standard,
                    isCompact: true, role: .ghost
                ) { onChange(JarvisFactoryColors.resetFields, false) }
            }
            .jarvisPadding(.horizontal, .medium)
            .jarvisPadding(.bottom, .medium)
        }
    }

    /// The label is the same tag Factory draws, so it previews the colour; the word keeps two equal colours apart.
    private func row(_ role: JarvisFactoryColorRole) -> some View {
        JarvisSettingsColourPicker(
            title: JarvisSettingsCopy.factoryColour(role), hex: colours.hex(role), role: role,
            isUnsaved: unsavedKeys.contains(role.settingKey), isDisabled: !canEdit,
            identifier: "settings.appearance.factory.\(role.rawValue)", drawn: factoryDrawn
        ) { hex, delayed in onChange([role.settingKey: .string(hex)], delayed) }
        .jarvisPadding(.horizontal, .medium)
    }

    private func factoryDrawn(_ hex: String) -> [JarvisSettingsColourPicker.Drawn] {
        [JarvisThemeMode.dark, .light].map { .init(mode: $0, hex: JarvisFactoryColors.shownHex(hex, mode: $0)) }
    }
}

/// The exact hex value in the colour picker. It follows the colour while a slider moves and commits a typed colour
/// once it is a full, valid hex.
struct JarvisSettingsHexField: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .body) private var fieldWidth = JarvisSettingsLayout.hexWidth
    let title: String
    let hex: String
    var isDisabled = false
    let onChange: (String) -> Void

    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        TextField(hex.isEmpty ? JarvisSettingsCopy.colourDefault : "#RRGGBB", text: $text)
            .font(JarvisFont.font(size: 13, weight: .medium, mono: true))
            .textInputAutocapitalization(.characters)
            .autocorrectionDisabled()
            .focused($focused)
            .jarvisPadding(.horizontal, .small)
            .frame(minWidth: dynamicTypeSize.isAccessibilitySize ? nil : fieldWidth,
                   maxWidth: dynamicTypeSize.isAccessibilitySize ? .infinity : fieldWidth)
            .frame(minHeight: theme.size.touchTarget)
            .background(design.palette.fillField, in: RoundedRectangle(cornerRadius: theme.radius.control))
            .disabled(isDisabled)
            .accessibilityLabel(title)
            .onAppear { text = hex }
            .onChange(of: hex) { _, new in if !focused { text = new } }
            .onChange(of: text) { _, new in
                guard focused, let next = JarvisColourChoice.normalised(new), next != hex else { return }
                onChange(next)
            }
            .onChange(of: focused) { _, isFocused in if !isFocused { text = hex } }
    }
}
