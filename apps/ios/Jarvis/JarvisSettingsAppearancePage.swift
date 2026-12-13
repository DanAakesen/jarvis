import JarvisCore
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
    private let startsNewTheme: Bool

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
        JarvisSettingsPage(title: JarvisSettingsCopy.appearance, model: nil, onLeave: { flushEdits() }) {
            themePanel
            modePanel
            dialsPanel
            switchesPanel
            noticeLine
            resetPanel
        }
        .jarvisMotion(.fast, value: editor)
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
                              isUnsaved: isUnsaved("accent", "accent-secondary", "app-icon", "theme-id", "themes"),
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
            editorColour(JarvisSettingsCopy.primary, hex: current.primary) { editor?.primary = $0 }
            editorColour(JarvisSettingsCopy.secondary, hex: current.secondary) { editor?.secondary = $0 }
            Text(JarvisSettingsCopy.themeSavesLook)
                .jarvisType(.caption).foregroundStyle(design.palette.inkFaint)
                .fixedSize(horizontal: false, vertical: true)
                .jarvisPadding(.horizontal, .medium)
            HStack(spacing: theme.spacing.small) {
                Button(JarvisSettingsCopy.save) { saveTheme() }
                    .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                    .disabled(!canEdit || trimmed.isEmpty || isFull)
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
                Spacer(minLength: 0)
                Button(JarvisSettingsCopy.cancel) { editor = nil }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .accessibilityIdentifier("settings.appearance.theme.cancel")
            }
            .jarvisPadding(.medium)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings.appearance.theme.editor")
    }

    private func editorColour(_ title: String, hex: String, onChange: @escaping (String) -> Void) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Text(title).font(JarvisFont.font(size: 13, weight: .medium)).foregroundStyle(design.palette.ink)
            HStack(spacing: theme.spacing.small) {
                JarvisSettingsHueStrip(title: title, hex: hex, isDisabled: !canEdit) { onChange($0) }
                JarvisSettingsHexField(title: title, hex: hex, isDisabled: !canEdit) { onChange($0) }
            }
        }
        .jarvisPadding(.horizontal, .medium)
        .jarvisPadding(.bottom, .medium)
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
                JarvisSettingsRow(title: JarvisSettingsCopy.glowColour, isUnsaved: isUnsaved("card-glow-color"), trailingFills: true) {
                    HStack(spacing: theme.spacing.small) {
                        let hex = value("card-glow-color")?.stringValue ?? JarvisThemeSelection.standard.primaryHex
                        JarvisSettingsHueStrip(title: JarvisSettingsCopy.glowColour, hex: hex, isDisabled: !canEdit) {
                            change(["card-glow-color": .string($0)], delayed: true)
                        }
                        JarvisSettingsHexField(title: JarvisSettingsCopy.glowColour, hex: hex, isDisabled: !canEdit) {
                            change(["card-glow-color": .string($0)])
                        }
                    }
                }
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
        if let pair = JarvisThemeID.orange.storedPair {
            fields["accent"] = .string(pair.primary)
            fields["accent-secondary"] = .string(pair.secondary)
        }
        fields["app-icon"] = .string(JarvisThemeID.orange.rawValue)
        return fields
    }

    private var resetPanel: some View {
        let differs = resetFields.contains { !Self.same(draft[$0.key] ?? source?.value(area: "appearance", key: $0.key) ?? value($0.key), $0.value) }
        return JarvisLabelledButton(
            title: JarvisSettingsCopy.resetAppearance, systemImage: "arrow.counterclockwise",
            identifier: "settings.appearance.reset", isDisabled: !canEdit || !differs, isFullWidth: true
        ) {
            editor = nil
            change(resetFields)
        }
    }

    // MARK: Themes

    /// The look a saved theme keeps besides its two colours: glow, finish, corners, background and the app icon.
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
        let icon = current.builtIn.flatMap(JarvisThemeLibrary.iconSetting)
            ?? JarvisThemeLibrary.normalizedIcon(value("app-icon")?.stringValue) ?? JarvisThemeID.orange.rawValue
        values["app-icon"] = .string(icon)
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

/// A hex field next to a hue strip. It follows the colour while the strip is dragged and commits a typed colour once
/// it is a full, valid hex.
struct JarvisSettingsHexField: View {
    @Environment(\.jarvisDesign) private var design
    let title: String
    let hex: String
    var isDisabled = false
    let onChange: (String) -> Void

    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        TextField("#RRGGBB", text: $text)
            .font(JarvisFont.font(size: 13, weight: .medium, mono: true))
            .textInputAutocapitalization(.characters)
            .autocorrectionDisabled()
            .focused($focused)
            .frame(width: JarvisSettingsLayout.hexWidth)
            .disabled(isDisabled)
            .accessibilityLabel(title)
            .onAppear { text = hex }
            .onChange(of: hex) { _, new in if !focused { text = new } }
            .onChange(of: text) { _, new in
                guard focused, let rgba = JarvisRGBA(hex: new), new.drop(while: { $0 == "#" }).count == 6,
                      rgba.hex != hex else { return }
                onChange(rgba.hex)
            }
            .onChange(of: focused) { _, isFocused in if !isFocused { text = hex } }
    }
}
