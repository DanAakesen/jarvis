import JarvisCore
import SwiftUI
import UIKit

/// Appearance. Theme, mode and the dials are applied on this iPhone as soon as they change and synced after a short
/// pause, through `JarvisNativeAppearance`, the same path the older editor used. Nothing is written on open and
/// nothing is written when a value does not change.
struct JarvisSettingsAppearancePage: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage(JarvisOpening.enabledKey) private var openingEnabled = true
    @AppStorage(JarvisNeuralEffects.motionEnabledKey) private var backgroundMotion = true

    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage
    let onFailure: (Error) -> Void

    private enum Notice: Equatable { case none, syncing, synced, phoneOnly, failed(String) }

    @State private var draft: [String: JarvisSettingsValue] = [:]
    @State private var customOpen: Bool
    @State private var notice: Notice = .none
    @State private var savedAt: Date?
    @State private var editTask: Task<Void, Never>?
    @State private var syncTask: Task<Void, Never>?
    @State private var showsMore = false

    private static let handled: Set<String> = [
        "theme", "accent", "accent-secondary", "card-glow", "card-glow-color", "gradient", "frost", "glass",
        "radius", "density", "motion", "opening-screen", "background-motion", "app-icon",
    ]
    private static let defaultRadius = 24

    init(model: JarvisSettingsSaveModel, language: JarvisAppLanguage, startsCustom: Bool = false,
         onFailure: @escaping (Error) -> Void) {
        self.model = model
        self.language = language
        self.onFailure = onFailure
        _customOpen = State(initialValue: startsCustom)
    }

    // MARK: Values

    private var source: JarvisSettingsResponse? { JarvisNativeAppearance.shared.editorResponse(model.response) }
    private var registry: JarvisSettingsValue? { source?.options["appearanceRegistry"] }
    private var canEdit: Bool { model.canEdit }

    private func value(_ key: String) -> JarvisSettingsValue? {
        draft[key] ?? source?.value(area: "appearance", key: key)
            ?? source?.options["appearanceDefaults"]?[key] ?? registry?[key]?["default"]
    }

    private func percent(_ control: JarvisMaterialControl) -> Double {
        Double(value(control.rawValue)?.integerValue ?? control.defaultPercent)
    }

    private func options(_ key: String, fallback: [String]) -> [String] {
        let values = registry?[key]?["schema"]?["enum"]?.arrayValues ?? []
        return values.isEmpty ? fallback : values
    }

    private func optionTitle(_ value: String) -> String {
        jarvisSettingsOptionTitle(value, language: language).capitalized
    }

    private func pairs(_ values: [String]) -> [(value: String, title: String)] {
        values.map { (value: $0, title: optionTitle($0)) }
    }

    private var selection: JarvisThemeSelection {
        JarvisThemeSelection(storedPrimary: value("accent")?.stringValue, storedSecondary: value("accent-secondary")?.stringValue)
    }

    private func isUnsaved(_ keys: String...) -> Bool { keys.contains { draft[$0] != nil } }

    // MARK: Body

    var body: some View {
        JarvisSettingsPage(title: JarvisSettingsCopy.appearance, model: nil, onLeave: { flushEdits() }) {
            noticeLine
            themePanel
            modePanel
            dialsPanel
            switchesPanel
            morePanel
            resetPanel
        }
        .jarvisMotion(.fast, value: customOpen)
        .jarvisMotion(.fast, value: showsMore)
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

    // MARK: Panels

    private var themePanel: some View {
        let current = selection
        let shown: JarvisThemeID = customOpen ? .custom : current.id
        return JarvisSettingsGroupPanel(title: "") {
            JarvisSettingsRow(title: JarvisSettingsCopy.theme, isUnsaved: isUnsaved("accent", "accent-secondary", "app-icon"),
                              showsDivider: false) {
                JarvisThemePicker(
                    selection: shown,
                    onSelect: { choose($0) },
                    onCustom: { customOpen.toggle() },
                    customHex: current.id == .custom ? current.primaryHex : nil
                )
                .disabled(!canEdit)
            }
            if customOpen {
                JarvisSettingsInPlaceBox {
                    customColour(JarvisSettingsCopy.primary, key: "accent", hex: current.primaryHex)
                    customColour(JarvisSettingsCopy.secondary, key: "accent-secondary", hex: current.secondaryHex)
                }
                .jarvisPadding(.horizontal, .medium)
                .jarvisPadding(.bottom, .medium)
            }
        }
    }

    private func customColour(_ title: String, key: String, hex: String) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Text(title).font(JarvisFont.font(size: 13, weight: .medium)).foregroundStyle(design.palette.ink)
            HStack(spacing: theme.spacing.small) {
                JarvisSettingsHueStrip(title: title, hex: hex, isDisabled: !canEdit) { setCustom(key, $0) }
                JarvisSettingsHexField(title: title, hex: hex, isDisabled: !canEdit) { setCustom(key, $0) }
            }
        }
        .jarvisPadding(.medium)
    }

    private var modePanel: some View {
        JarvisSettingsGroupPanel(title: "") {
            JarvisSettingsChoiceRow(
                title: JarvisSettingsCopy.mode,
                options: pairs(options("theme", fallback: ["dark", "light", "system"])),
                selection: value("theme")?.stringValue ?? "system", isUnsaved: isUnsaved("theme"), isDisabled: !canEdit,
                showsDivider: false, identifier: "settings.appearance.theme"
            ) { change(["theme": .string($0)]) }
            JarvisSettingsChoiceRow(
                title: JarvisSettingsCopy.glow,
                options: JarvisCardGlow.allCases.map { (value: $0.rawValue, title: $0.rawValue.capitalized) },
                selection: value("card-glow")?.stringValue ?? "primary", isUnsaved: isUnsaved("card-glow"),
                isDisabled: !canEdit, identifier: "settings.appearance.card-glow"
            ) { change(["card-glow": .string($0)]) }
            if value("card-glow")?.stringValue == "custom" {
                JarvisSettingsRow(title: JarvisSettingsCopy.glowColour, isUnsaved: isUnsaved("card-glow-color"), trailingFills: true) {
                    HStack(spacing: theme.spacing.small) {
                        let hex = value("card-glow-color")?.stringValue ?? JarvisPalette.defaultPrimaryHex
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
                options: pairs(options("density", fallback: ["compact", "comfortable"])),
                selection: value("density")?.stringValue ?? "comfortable", isUnsaved: isUnsaved("density"),
                isDisabled: !canEdit, identifier: "settings.appearance.density"
            ) { change(["density": .string($0)]) }
        }
    }

    private var dialsPanel: some View {
        JarvisSettingsGroupPanel(title: JarvisSettingsCopy.dials) {
            JarvisSettingsSliderRow(
                title: JarvisSettingsCopy.corners, value: value("radius")?.numberValue ?? Double(Self.defaultRadius),
                range: 0...JarvisDesignTokens.Radius.maximumSetting, step: 1, isUnsaved: isUnsaved("radius"),
                isDisabled: !canEdit, showsDivider: false,
                identifier: "settings.appearance.radius"
            ) { change(["radius": .integer(Int($0.rounded()))], delayed: true) }
            ForEach(JarvisMaterialControl.allCases, id: \.self) { control in
                JarvisSettingsSliderRow(
                    title: control.rawValue.capitalized, value: percent(control), range: 0...100, step: 1,
                    isUnsaved: isUnsaved(control.rawValue), isDisabled: !canEdit,
                    identifier: "settings.appearance.\(control.rawValue)"
                ) { change([control.rawValue: .integer(Int($0.rounded()))], delayed: true) }
            }
        }
    }

    private var switchesPanel: some View {
        JarvisSettingsGroupPanel(title: JarvisSettingsCopy.motion) {
            JarvisSettingsChoiceRow(
                title: JarvisSettingsCopy.motion,
                options: pairs(options("motion", fallback: ["full", "calm", "reduced"])),
                selection: value("motion")?.stringValue ?? "full", isUnsaved: isUnsaved("motion"), isDisabled: !canEdit,
                showsDivider: false, identifier: "settings.appearance.motion"
            ) { change(["motion": .string($0)]) }
            JarvisSettingsSwitchRow(
                title: JarvisSettingsCopy.backgroundMotion, note: JarvisSettingsCopy.backgroundMotionNote,
                isOn: Binding(get: { value("background-motion")?.booleanValue ?? backgroundMotion },
                              set: { change(["background-motion": .boolean($0)]) }),
                isUnsaved: isUnsaved("background-motion"), isDisabled: !canEdit,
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

    // MARK: More appearance (per-surface colours and any other registry field)

    private var extraKeys: [String] {
        guard case .object(let fields)? = registry else { return JarvisSurfaceSettings.keys }
        var keys = Set(JarvisSurfaceSettings.keys.filter { fields[$0] != nil })
        for (key, field) in fields where !Self.handled.contains(key) && field["nativeEditor"]?.booleanValue == true {
            keys.insert(key)
        }
        return keys.sorted()
    }

    @ViewBuilder private var morePanel: some View {
        let keys = extraKeys
        if !keys.isEmpty {
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.moreAppearance) {
                JarvisSettingsNavRow(
                    title: JarvisSettingsCopy.moreAppearance, note: JarvisSettingsCopy.moreAppearanceNote,
                    showsChevron: false, showsDivider: showsMore, identifier: "settings.appearance.more"
                ) { showsMore.toggle() }
                if showsMore {
                    ForEach(Array(keys.enumerated()), id: \.element) { index, key in
                        extraRow(key, showsDivider: index > 0)
                    }
                }
            }
        }
    }

    @ViewBuilder private func extraRow(_ key: String, showsDivider: Bool) -> some View {
        let field = registry?[key]
        let label = field?["label"]?[language.rawValue]?.stringValue ?? key.replacingOccurrences(of: "-", with: " ").capitalized
        let schema = field?["schema"]
        let current = value(key)
        if let enumValues = schema?["enum"]?.arrayValues, !enumValues.isEmpty {
            JarvisSettingsChoiceRow(
                title: label, options: pairs(enumValues), selection: current?.stringValue ?? enumValues[0],
                isUnsaved: isUnsaved(key), isDisabled: !canEdit, showsDivider: showsDivider,
                identifier: "settings.appearance.\(key)"
            ) { change([key: .string($0)]) }
        } else if schema?["type"]?.stringValue == "boolean" {
            JarvisSettingsSwitchRow(
                title: label, isOn: Binding(get: { current?.booleanValue ?? false }, set: { change([key: .boolean($0)]) }),
                isUnsaved: isUnsaved(key), isDisabled: !canEdit, showsDivider: showsDivider,
                identifier: "settings.appearance.\(key)"
            )
        } else if let minimum = schema?["minimum"]?.numberValue, let maximum = schema?["maximum"]?.numberValue, minimum < maximum {
            JarvisSettingsSliderRow(
                title: label, value: current?.numberValue ?? minimum, range: minimum...maximum,
                step: schema?["type"]?.stringValue == "integer" ? 1 : (maximum - minimum) / 100, fractionDigits: 0,
                isUnsaved: isUnsaved(key), isDisabled: !canEdit, showsDivider: showsDivider,
                identifier: "settings.appearance.\(key)"
            ) {
                change([key: schema?["type"]?.stringValue == "integer" ? .integer(Int($0.rounded())) : .number($0)], delayed: true)
            }
        } else {
            JarvisSettingsRow(title: label, isUnsaved: isUnsaved(key), showsDivider: showsDivider) {
                HStack(spacing: theme.spacing.small) {
                    if current?.stringValue != nil {
                        Button(JarvisSettingsCopy.reset) { change([key: .null]) }
                            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                            .disabled(!canEdit)
                    }
                    ColorPicker(label, selection: Binding(
                        get: { current?.stringValue.flatMap { JarvisRGBA(hex: $0)?.color } ?? design.palette.fillControl },
                        set: { if let hex = Self.hex(of: $0) { change([key: .string(hex)], delayed: true) } }
                    ), supportsOpacity: false)
                    .labelsHidden()
                    .disabled(!canEdit)
                }
            }
        }
    }

    private static func hex(of color: Color) -> String? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let rgb = UIColor(color).cgColor.converted(to: space, intent: .defaultIntent, options: nil),
              let components = rgb.components, components.count >= 3 else { return nil }
        let bytes = components.prefix(3).map { Int((min(1, max(0, $0)) * 255).rounded()) }
        return String(format: "#%02X%02X%02X", bytes[0], bytes[1], bytes[2])
    }

    // MARK: Reset

    private var resetFields: [String: JarvisSettingsValue] {
        var fields: [String: JarvisSettingsValue] = [:]
        for control in JarvisMaterialControl.allCases { fields[control.rawValue] = .integer(control.defaultPercent) }
        fields["radius"] = .integer(Self.defaultRadius)
        fields["card-glow"] = .string("primary")
        fields["density"] = registry?["density"]?["default"] ?? .string("comfortable")
        fields["motion"] = registry?["motion"]?["default"] ?? .string("full")
        return fields
    }

    private var resetPanel: some View {
        let differs = resetFields.contains { !Self.same(value($0.key), $0.value) }
        return JarvisLabelledButton(
            title: JarvisSettingsCopy.resetAppearance, systemImage: "arrow.counterclockwise",
            identifier: "settings.appearance.reset", isDisabled: !canEdit || !differs, isFullWidth: true
        ) { change(resetFields) }
    }

    // MARK: Changing

    private static func same(_ left: JarvisSettingsValue?, _ right: JarvisSettingsValue?) -> Bool {
        if let a = left?.numberValue, let b = right?.numberValue { return a == b }
        return left == right
    }

    private func choose(_ id: JarvisThemeID) {
        guard canEdit else { return }
        guard id != .custom, let pair = id.storedPair, let icon = JarvisIconTheme(theme: id) else {
            customOpen = true
            return
        }
        customOpen = false
        change(["app-icon": .string(icon.setting), "accent": .string(pair.primary), "accent-secondary": .string(pair.secondary)])
    }

    private func setCustom(_ key: String, _ hex: String) {
        guard let rgba = JarvisRGBA(hex: hex) else { return }
        var fields: [String: JarvisSettingsValue] = [key: .string(rgba.hex)]
        // The first custom colour stores both, so the pair reads back as Custom and not as a preset.
        let current = selection
        if key == "accent" { fields["accent-secondary"] = .string(draft["accent-secondary"]?.stringValue ?? current.secondaryHex) }
        else { fields["accent"] = .string(draft["accent"]?.stringValue ?? current.primaryHex) }
        change(fields, delayed: true)
    }

    private func change(_ fields: [String: JarvisSettingsValue], delayed: Bool = false) {
        guard canEdit else { return }
        let changed = fields.filter { !Self.same(value($0.key), $0.value) }
        guard !changed.isEmpty else { return }
        draft.merge(changed) { _, new in new }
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
        guard !fields.isEmpty else { return }
        do {
            try JarvisNativeAppearance.shared.edit(fields, base: model.response)
            draft = draft.filter { fields[$0.key] != $0.value }
            scheduleSync(delay: !fields.isEmpty)
        } catch {
            draft = draft.filter { fields[$0.key] != $0.value }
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
        } catch {
            notice = .failed(JarvisSettingsCopy.notSyncedKept)
            onFailure(error)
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
