import JarvisCore
import SwiftUI
import UIKit

private enum JarvisSettingsFieldKind {
    case choice
    case text
    case multiline
    case number
    case toggle
    case colour
}

private struct JarvisSettingsField: Identifiable {
    let id: String
    let title: JarvisSettingsLocalizationKey
    let kind: JarvisSettingsFieldKind
    let options: [String]
    let maximumLength: Int?
}

enum JarvisIconTheme: String, CaseIterable {
    case orange = "Orange", red = "Red", teal = "Teal", blue = "Blue"

    /// The stored `app-icon` value. Blue replaces violet (owner decision): it keeps the shared contract's `violet`
    /// id until the contract is renamed, so a stored violet opens as Blue and the backend accepts the choice.
    var setting: String { self == .blue ? "violet" : rawValue.lowercased() }
    var iconName: String? { self == .orange ? nil : "Orb" + rawValue }
    /// The design's theme swatch (`project/tokens.json`).
    var primary: String {
        switch self {
        case .orange: "#" + JarvisPalette.defaultPrimaryHex
        case .red: "#FF0000"
        case .teal: "#14CBA5"
        case .blue: "#4C8DF6"
        }
    }
}

struct JarvisSettingsEditorView: View {
    private static let themeThumbnailSize: CGFloat = 48
    private static let themeThumbnailCornerRadius: CGFloat = 11
    private static let previewOrbSize: CGFloat = 68

    let detail: JarvisSettingsDetail
    let response: JarvisSettingsResponse?
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let readOnly: Bool
    let onSaved: (JarvisSettingsResponse) -> Void
    let onFailure: (Error) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @State private var draft: [String: String] = [:]
    @State private var editState: JarvisSettingsEditState?
    @State private var material = JarvisMaterialSettings()
    @State private var pendingTheme: JarvisIconTheme?
    @State private var saving = false
    @State private var selectedCard = "next"
    @State private var error: String?
    @State private var profileHistory: [JarvisProfileHistoryEntry] = []
    @State private var historyError: String?
    @State private var restoringProfile = false

    private var fields: [JarvisSettingsField] {
        switch detail {
        case .appearance:
            return [
                choice("appearance.theme", .theme, response?.options["themes"]?.arrayValues ?? []),
                colour("appearance.accent", .primaryColour),
                colour("appearance.accent-secondary", .secondaryColour),
                choice("appearance.card-glow", .cardGlow, JarvisCardGlow.allCases.map(\.rawValue)),
                colour("appearance.card-glow-color", .customGlowColour),
            ] + JarvisSurfaceSettings.keys.map { colour("appearance." + $0, .primaryColour) }
        case .instructions, .personality, .identity:
            return [
                multiline("identity.description", .soul, maximumLength: 3_000),
                multiline("aboutMe.text", .aboutMe, maximumLength: 3_000),
                choice("personality.responseStyle", .responseStyle, response?.options["personalityResponseStyles"]?.arrayValues ?? []),
                multiline("personality.modeInstructions.present", .presentInstructions, maximumLength: 2_000),
                multiline("personality.modeInstructions.away", .awayInstructions, maximumLength: 2_000),
                multiline("personality.modeInstructions.on_the_move", .onTheMoveInstructions, maximumLength: 2_000),
                multiline("homeBrief.instruction", .homeBriefInstruction, maximumLength: 2_000),
                number("homeBrief.maxVisibleLines", .homeBriefLines, integer: true),
                toggle("presentation.showWork", .showWork),
            ]
        case .voice:
            return [
                toggle("voice.minimizeWindowsOnVoiceStart", .voiceMinimizeWindows),
            ]
        case .research:
            return [
                choice("research.depth", .researchDepth, response?.options["researchDepths"]?.arrayValues ?? []),
                number("research.maxSources", .maximumSources, integer: true),
            ]
        case .jarvisModel:
            return [
                choice("jarvis.model", .model, response?.options["jarvisModels"]?.arrayValues ?? []),
                choice("jarvis.reasoning", .reasoning, response?.options["reasoningEfforts"]?.arrayValues ?? []),
            ]
        case .decisions:
            return [choice("decisions.provider", .provider, response?.options["decisionProviders"]?.arrayValues ?? [])]
        case .roleModels:
            return response.map(roleFields) ?? []
        case .codingAgents:
            return [
                choice("codex.model", .codex, response?.options["codexModels"]?.arrayValues ?? []),
                choice("codex.reasoning", .reasoning, response?.options["codexReasoningEfforts"]?.arrayValues ?? []),
                choice("copilot.model", .copilot, response?.options["copilotModels"]?.arrayValues ?? []),
            ]
        case .limits:
            return [
                number("global.maxParallelTasks", .maxParallelTasks, integer: true),
                number("global.maxCheckAttempts", .maxCheckAttempts, integer: true),
                number("global.screenShareDailyFrameCap", .screenShareDailyFrameCap, integer: true),
                number("global.visionDailyBudgetUsd", .visionDailyBudget, integer: false),
                number("global.conversationSummaryDailyLimit", .summariesDailyLimit, integer: true),
            ]
        case .projectDefaults:
            return [
                text("newProjects.owner", .projectOwner, maximumLength: 39),
                choice("newProjects.visibility", .visibility, response?.options["projectVisibilities"]?.arrayValues ?? []),
                text("newProjects.templatesRepository", .templatesRepository, maximumLength: 140),
                choice("newProjects.defaultAgent", .defaultAgent, response?.options["projectAgents"]?.arrayValues ?? []),
                choice("newProjects.policy", .projectPolicy, response?.options["projectPolicies"]?.arrayValues ?? []),
                number("newProjects.maxParallelTasks", .maxProjectTasks, integer: true),
                text("newProjects.defaultBranch", .defaultBranch, maximumLength: 255),
            ]
        default:
            return []
        }
    }

    private var title: String {
        let key: JarvisSettingsLocalizationKey = switch detail {
        case .appearance: .appearanceRow
        case .instructions, .personality, .identity: .instructionsRow
        case .voice: .voiceRow
        case .research: .researchRow
        case .jarvisModel: .jarvisModelRow
        case .decisions: .decisionsRow
        case .roleModels: .rolesRow
        case .codingAgents: .codingAgentsRow
        case .limits: .limitsRow
        case .projectDefaults: .projectDefaultsRow
        default: .title
        }
        return JarvisSettingsLocalization.string(key, language: language)
    }

    private var hasChanges: Bool {
        editState?.isDirty == true
    }

    private var previewPalette: JarvisPaletteSelection {
        func hex(_ field: String, fallback: String) -> String {
            let value = draft[field] ?? initialValue(for: field)
            return value.isEmpty ? fallback : value
        }
        return JarvisPaletteSelection(
            primaryHex: hex("appearance.accent", fallback: JarvisPalette.defaultPrimaryHex),
            secondaryHex: hex("appearance.accent-secondary", fallback: JarvisPalette.defaultSecondaryHex)
        ) ?? .standard
    }

    private var selectedIcon: JarvisIconTheme {
        if let pendingTheme { return pendingTheme }
        let saved = response?.string(area: "appearance", key: "app-icon")
        return JarvisIconTheme.allCases.first { $0.setting == saved }
            ?? JarvisIconTheme.allCases.first { $0.iconName == UIApplication.shared.alternateIconName } ?? .orange
    }

    private var iconChoices: [JarvisIconTheme] {
        guard case .array(let presets)? = response?.options["orbPresets"] else { return JarvisIconTheme.allCases }
        return presets.compactMap { preset in JarvisIconTheme.allCases.first { $0.setting == preset["id"]?.stringValue } }
    }

    private func preset(_ theme: JarvisIconTheme, key: String, fallback: String) -> String {
        // The shared presets still name and colour this entry Violet; the app shows Blue.
        guard theme != .blue, case .array(let presets)? = response?.options["orbPresets"] else { return fallback }
        return presets.first { $0["id"]?.stringValue == theme.setting }?[key]?.stringValue ?? fallback
    }

    private var themeChoices: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 62))]) {
            ForEach(iconChoices, id: \.self) { theme in
                let accent = preset(theme, key: "primary", fallback: theme.primary)
                let label = preset(theme, key: "label", fallback: theme.rawValue)
                let selected = previewPalette.primaryHex.caseInsensitiveCompare(String(accent.dropFirst())) == .orderedSame
                    && selectedIcon == theme
                Button {
                    guard let primary = fields.first(where: { $0.id == "appearance.accent" }) else { return }
                    pendingTheme = theme
                    editState?.set(.string(theme.setting), area: "appearance", key: "app-icon")
                    setDraft(accent, for: primary)
                } label: {
                    VStack {
                        Image("Theme" + theme.rawValue).resizable().scaledToFit()
                            .frame(width: Self.themeThumbnailSize, height: Self.themeThumbnailSize)
                            .clipShape(RoundedRectangle(cornerRadius: Self.themeThumbnailCornerRadius)).accessibilityHidden(true)
                        HStack(spacing: 2) {
                            if selected { JarvisIcon(.checkmark) }
                            Text(label)
                        }.font(.caption)
                    }
                }.buttonStyle(.plain).accessibilityLabel(label)
                    .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
    }

    private var appearanceRegistry: JarvisSettingsValue? {
        response?.options["appearanceRegistry"]
    }

    private func appearanceKeys(in group: String) -> [String] {
        guard case .object(let fields)? = appearanceRegistry else { return [] }
        return fields.keys.sorted().filter { key in
            fields[key]?["group"]?.stringValue == group && fields[key]?["nativeEditor"]?.booleanValue == true
        }
    }

    private func appearanceLabel(_ key: String, fallback: String) -> String {
        appearanceRegistry?[key]?["label"]?[language.rawValue]?.stringValue ?? fallback
    }

    private var draftMaterial: JarvisMaterialSettings {
        JarvisMaterialSettings(material.percentages,
            glow: JarvisCardGlow(rawValue: draft["appearance.card-glow"] ?? "") ?? .primary,
            customHex: draft["appearance.card-glow-color"] ?? JarvisPalette.defaultPrimaryHex)
    }

    private var previewCardTone: Color {
        JarvisSurfacePalette.color(hex: draft["appearance.surface-next"])
            ?? JarvisSurfacePalette.color(hex: draft["appearance.surface-card"])
            ?? JarvisDashboardCardMetrics.defaultTone(colorScheme)
    }

    private var validDraft: Bool {
        fields.allSatisfy { field in
            guard let value = typedValue(for: field, rawValue: draft[field.id] ?? "") else { return false }
            if field.kind == .colour { return value == .null || value.stringValue != nil }
            let parts = field.id.split(separator: ".", maxSplits: 1).map(String.init)
            let bounds = field.kind == .number && parts.count == 2
                ? JarvisSettingsLogic.numericBounds(area: parts[0], key: parts[1])
                : nil
            return JarvisSettingsLogic.validSettingsFieldValue(
                value,
                options: field.kind == .choice ? options(for: field) : nil,
                maximumLength: field.maximumLength,
                numericBounds: bounds,
                integerOnly: field.kind == .number && field.title != .visionDailyBudget
            )
        }
    }

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    var body: some View {
        JarvisForm {
            if let error {
                Text(error)
                    .foregroundStyle(JarvisStatusRole.failure.color)
            }
            if detail == .appearance {
                Section("Basic") {
                    themeChoices
                    registryAppearanceRows(in: "basic")
                }.disabled(response == nil || readOnly || saving)
            }
            ForEach(fields.filter { !$0.id.contains(".surface-") && !$0.id.hasPrefix("appearance.card-glow") }) { field in
                fieldRow(field)
                    .disabled(response == nil || readOnly || saving)
                    .accessibilityHint(response == nil ? copy(.unavailable) : (readOnly ? copy(.readOnly) : ""))
            }
            if detail == .instructions {
                Section(copy(.profileHistory)) {
                    if let historyError {
                        Text(historyError).foregroundStyle(JarvisTextTone.secondary.style)
                        JarvisLabelledButton(title: copy(.retry), systemImage: "arrow.clockwise", isDisabled: restoringProfile) {
                            Task { await loadProfileHistory() }
                        }
                    } else {
                        let newestRevisions = Dictionary(grouping: profileHistory, by: \.field)
                            .compactMapValues { $0.map(\.revision).max() }
                        if profileHistory.isEmpty {
                            Text(copy(.profileHistoryEmpty)).foregroundStyle(JarvisTextTone.secondary.style)
                        }
                        ForEach(profileHistory.sorted { $0.changedAt > $1.changedAt }) { entry in
                            let isCurrent = newestRevisions[entry.field] == entry.revision
                            HStack {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("\(entry.field == "soul" ? copy(.soul) : copy(.aboutMe)) · \(copy(.revision)) \(entry.revision)")
                                    Text(entry.changedAt).font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                                    if let sourceIds = entry.sourceMessageIds, !sourceIds.isEmpty {
                                        Text("\(copy(.profileSources)): \(sourceIds.joined(separator: ", "))")
                                            .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                                    }
                                }
                                Spacer(minLength: 8)
                                if isCurrent {
                                    Text(copy(.currentProfileRevision))
                                        .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                                } else {
                                    JarvisLabelledButton(title: copy(.restore), isBusy: restoringProfile, isDisabled: readOnly) {
                                        Task { await restoreProfile(entry) }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if detail == .appearance {
                Section("Surface appearance") {
                    ZStack {
                        JarvisLatticeOrbView(activity: .calm, isStatic: true, palette: previewPalette)
                            .frame(width: Self.previewOrbSize, height: Self.previewOrbSize).accessibilityHidden(true)
                        HStack {
                            Text("Up Next").font(.headline)
                            Spacer()
                            JarvisIcon(.calendar).foregroundStyle(previewPalette.primaryColor)
                        }
                        .padding().background {
                            JarvisMaterialSurface(in: RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous),
                                                  style: .card, tint: previewCardTone, highlight: draftMaterial.cardHighlight(palette: previewPalette),
                                                  solid: (colorScheme == .dark ? theme.material.darkSolidFallback : theme.material.lightSolidFallback))
                        }
                    }
                    .accessibilityElement(children: .ignore).accessibilityLabel("Material preview")
                    ForEach(fields.filter { $0.id == "appearance.card-glow" ||
                        ($0.id == "appearance.card-glow-color" && draftMaterial.glow == .custom) }) { field in
                        fieldRow(field)
                    }
                    ForEach(JarvisMaterialControl.allCases, id: \.self) { control in
                        let percent = material.percentages[control.rawValue] ?? control.defaultPercent
                        let label = appearanceLabel(control.rawValue, fallback: control.rawValue.capitalized)
                        VStack(alignment: .leading) {
                            HStack {
                                Text(label)
                                Spacer()
                                Text(Double(percent) / 100, format: .percent).monospacedDigit().foregroundStyle(JarvisTextTone.secondary.style)
                            }.accessibilityHidden(true)
                            Slider(value: Binding(get: { Double(percent) },
                                                  set: { setMaterial(Int($0.rounded()), for: control) }),
                                   in: 0...100, step: 1)
                                .accessibilityLabel(label)
                                .accessibilityValue(Text(Double(percent) / 100, format: .percent))
                                .accessibilityIdentifier("settings.material." + control.rawValue)
                        }
                    }
                    Button("Restore default finish") {
                        for control in JarvisMaterialControl.allCases { setMaterial(control.defaultPercent, for: control) }
                    }.disabled(material.percentages == JarvisMaterialSettings().percentages)
                }.disabled(response == nil || readOnly || saving)
                Section("Advanced") {
                    registryAppearanceRows(in: "advanced")
                    ForEach(fields.filter { field in JarvisSurfaceSettings.roles.contains(surfaceRole(field)) }) { field in
                        fieldRow(field)
                    }
                    DisclosureGroup("Individual cards") {
                        Picker("Card", selection: $selectedCard) {
                            ForEach(JarvisSurfaceSettings.cards, id: \.self) { role in
                                Text(JarvisSurfacePalette.label(role)).tag(role)
                            }
                        }
                        if let field = fields.first(where: { surfaceRole($0) == selectedCard }) {
                            fieldRow(field)
                            Button("Use shared card color") { setDraft("", for: field) }
                        }
                    }
                }.disabled(response == nil || readOnly || saving)
                Button(copy(.restoreColours)) {
                    for field in fields where field.kind == .colour {
                        setDraft("", for: field)
                    }
                }
                .disabled(response == nil || readOnly || saving || !fields.contains {
                    $0.kind == .colour && !(draft[$0.id] ?? "").isEmpty
                })
            }
        }
        .environment(\.jarvisMaterialPreview, detail == .appearance ? material : nil)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .environment(\.locale, language.locale)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                JarvisSheetConfirmButton(
                    title: copy(.save),
                    isWorking: saving,
                    isDisabled: client == nil || response == nil || readOnly || !hasChanges || !validDraft
                ) { Task { await save() } }
                .accessibilityHint(client == nil || response == nil ? copy(.unavailable) : (readOnly ? copy(.readOnly) : ""))
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .task {
            initializeDraft()
            if detail == .instructions { await loadProfileHistory() }
        }
        .onChange(of: response) { _, _ in
            if detail == .appearance, !hasChanges {
                editState = nil
                pendingTheme = nil
            }
            initializeDraft()
        }
        .onChange(of: readOnly) { _, isReadOnly in
            if isReadOnly { error = copy(.readOnly) }
        }
    }

    private func registryAppearanceRows(in group: String) -> some View {
        ForEach(appearanceKeys(in: group), id: \.self) { key in
            if let field = appearanceRegistry?[key] {
                registryAppearanceRow(key, field: field)
                    .accessibilityIdentifier("settings.field.appearance.\(key)")
            }
        }
    }

    @ViewBuilder private func registryAppearanceRow(_ key: String, field: JarvisSettingsValue) -> some View {
        let label = appearanceLabel(key, fallback: key.capitalized)
        let initial = key == "radius" ? JarvisSettingsValue.number(JarvisThemeSpec.baseline.radius.surface) : field["default"]
        let current = editState?.value["appearance"]?[key] ?? initial
        let schema = field["schema"]
        if let options = schema?["enum"]?.arrayValues, let selected = current?.stringValue {
            Picker(label, selection: Binding(
                get: { selected },
                set: { setAppearanceValue(.string($0), key: key) }
            )) {
                ForEach(options, id: \.self) { value in Text(value.capitalized).tag(value) }
            }
        } else if schema?["type"]?.stringValue == "boolean", let selected = current?.booleanValue {
            Toggle(label, isOn: Binding(get: { selected }, set: { setAppearanceValue(.boolean($0), key: key) }))
        } else if let minimum = schema?["minimum"]?.numberValue,
                  let maximum = schema?["maximum"]?.numberValue, minimum < maximum {
            let value = current?.numberValue ?? minimum
            let step = schema?["type"]?.stringValue == "integer" || key == "radius" ? 1 : (maximum - minimum) / 100
            VStack(alignment: .leading) {
                LabeledContent(label) {
                    Text(value, format: .number.precision(.fractionLength(0...2))).monospacedDigit()
                }
                .accessibilityHidden(true)
                Slider(value: Binding(get: { min(max(value, minimum), maximum) },
                                      set: { setAppearanceValue(.number($0), key: key) }),
                       in: minimum...maximum, step: step)
                    .accessibilityLabel(label)
            }
        } else if schema?["type"] == .array([.string("string"), .string("null")]) {
            ColorPicker(label, selection: Binding(
                get: { JarvisSurfacePalette.color(hex: current?.stringValue) ?? (colorScheme == .dark ? theme.material.darkSolidFallback : theme.material.lightSolidFallback) },
                set: { if let hex = appearanceHex($0) { setAppearanceValue(.string(hex), key: key) } }
            ), supportsOpacity: false)
            if current?.stringValue != nil {
                JarvisLabelledButton(title: "Reset \(label)") { setAppearanceValue(.null, key: key) }
            }
        }
    }

    private func appearanceHex(_ selected: Color) -> String? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let rgb = UIColor(selected).cgColor.converted(to: space, intent: .defaultIntent, options: nil),
              let components = rgb.components, components.count >= 3 else { return nil }
        let bytes = components.prefix(3).map { Int((min(1, max(0, $0)) * 255).rounded()) }
        return String(format: "#%02X%02X%02X", bytes[0], bytes[1], bytes[2])
    }

    private func setAppearanceValue(_ value: JarvisSettingsValue, key: String) {
        guard var state = editState else { return }
        state.set(value, area: "appearance", key: key)
        editState = state
        error = nil
    }

    private func setMaterial(_ percent: Int, for control: JarvisMaterialControl) {
        guard var state = editState else { return }
        var values = material.percentages
        values[control.rawValue] = percent
        material = JarvisMaterialSettings(values)
        state.set(.integer(percent), area: "appearance", key: control.rawValue)
        editState = state
    }

    private func initializeDraft() {
        guard let response, editState == nil else { return }
        draft = Dictionary(uniqueKeysWithValues: fields.map { ($0.id, initialValue(for: $0.id)) })
        material = response.materialSettings
        editState = JarvisSettingsEditState(response.settings)
    }

    private func surfaceRole(_ field: JarvisSettingsField) -> String {
        field.id.replacingOccurrences(of: "appearance.surface-", with: "")
    }

    @ViewBuilder
    private func fieldRow(_ field: JarvisSettingsField) -> some View {
        switch field.kind {
        case .colour:
            ColorPicker(field.id.contains(".surface-") ? JarvisSurfacePalette.label(surfaceRole(field)) : copy(field.title), selection: Binding(
                get: {
                    let fallback: String
                    if JarvisSurfaceSettings.cards.contains(surfaceRole(field)) {
                        fallback = draft["appearance.surface-card"] ?? ""
                    } else if field.id == "appearance.accent" || field.id == "appearance.card-glow-color" {
                        fallback = JarvisPalette.defaultPrimaryHex
                    } else if field.id == "appearance.accent-secondary" {
                        fallback = JarvisPalette.defaultSecondaryHex
                    } else {
                        fallback = ""
                    }
                    let raw = (draft[field.id] ?? "").drop(while: { $0 == "#" })
                    let rgb = UInt32(raw, radix: 16)
                        ?? UInt32(fallback.drop(while: { $0 == "#" }), radix: 16) ?? 0x25303D
                    return Color(.sRGB, red: Double(rgb >> 16) / 255,
                                 green: Double(rgb >> 8 & 255) / 255, blue: Double(rgb & 255) / 255)
                },
                set: { selected in
                    if let hex = appearanceHex(selected) { setDraft(hex, for: field) }
                }
            ), supportsOpacity: false)
            .accessibilityIdentifier("settings.field.\(field.id)")
        case .choice:
            let available = options(for: field)
            if available.isEmpty {
                LabeledContent(copy(field.title), value: draft[field.id] ?? initialValue(for: field.id))
            } else {
                Picker(selection: binding(for: field)) {
                    ForEach(available, id: \.self) { value in
                        Text(field.id == "appearance.card-glow" ? value.capitalized : jarvisSettingsOptionTitle(value, language: language))
                            .tag(value)
                    }
                } label: {
                    if field.id == "appearance.theme" {
                        JarvisThemeHStack(spacing: .medium) {
                            JarvisLatticeOrbView(activity: .calm, isStatic: true, palette: previewPalette)
                                .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget,
                                       height: JarvisSwiftUITheme.baseline.size.touchTarget)
                                .accessibilityHidden(true)
                            Text(copy(field.title))
                        }
                    } else {
                        Text(copy(field.title))
                    }
                }
                .pickerStyle(.menu)
            }
        case .text:
            JarvisSettingsTextField(title: copy(field.title), text: binding(for: field),
                                    identifier: "settings.field.\(field.id)")
        case .multiline:
            JarvisSettingsTextField(title: copy(field.title), text: binding(for: field),
                                    identifier: "settings.field.\(field.id)", multiline: true)
        case .number:
            JarvisSettingsTextField(title: copy(field.title), text: binding(for: field),
                                    identifier: "settings.field.\(field.id)",
                                    keyboard: field.title == .visionDailyBudget ? .decimalPad : .numberPad)
        case .toggle:
            Toggle(copy(field.title), isOn: Binding(
                get: { draft[field.id] == "true" },
                set: { setDraft(String($0), for: field) }
            ))
        }
    }

    private func binding(for field: JarvisSettingsField) -> Binding<String> {
        Binding(
            get: { draft[field.id] ?? initialValue(for: field.id) },
            set: { setDraft($0, for: field) }
        )
    }

    private func typedValue(for field: JarvisSettingsField, rawValue: String) -> JarvisSettingsValue? {
        switch field.kind {
        case .colour:
            return rawValue.isEmpty ? .null : .string(rawValue)
        case .choice, .text, .multiline:
            return JarvisSettingsValue.string(rawValue)
        case .toggle:
            return JarvisSettingsValue.boolean(rawValue == "true")
        case .number:
            guard let number = Double(rawValue), number.isFinite else { return nil }
            if number.rounded() == number, let integer = Int(exactly: number) {
                return JarvisSettingsValue.integer(integer)
            }
            return JarvisSettingsValue.number(number)
        }
    }

    private func setDraft(_ rawValue: String, for field: JarvisSettingsField) {
        draft[field.id] = rawValue
        error = nil
        updateEditState(rawValue, for: field)
        guard let reasoningField = reasoningField(dependingOn: field),
              let replacement = options(for: reasoningField).first,
              !options(for: reasoningField).contains(draft[reasoningField.id] ?? initialValue(for: reasoningField.id))
        else { return }
        draft[reasoningField.id] = replacement
        updateEditState(replacement, for: reasoningField)
    }

    private func updateEditState(_ rawValue: String, for field: JarvisSettingsField) {
        guard let value = typedValue(for: field, rawValue: rawValue), var editState else { return }
        editState.set(value, path: field.id.split(separator: ".", maxSplits: 2).map(String.init))
        self.editState = editState
    }

    private func reasoningField(dependingOn field: JarvisSettingsField) -> JarvisSettingsField? {
        let id: String
        if field.id == "jarvis.model" {
            id = "jarvis.reasoning"
        } else if field.id.hasPrefix("roles."), field.id.hasSuffix(".model") {
            let parts = field.id.split(separator: ".").map(String.init)
            guard parts.count == 3 else { return nil }
            id = "roles.\(parts[1]).reasoningEffort"
        } else {
            return nil
        }
        return fields.first { $0.id == id }
    }

    private func initialValue(for id: String) -> String {
        guard let response else { return "" }
        let parts = id.split(separator: ".", maxSplits: 2).map(String.init)
        let value: JarvisSettingsValue?
        if parts.count == 3 {
            value = response.settings[parts[0]]?[parts[1]]?[parts[2]]
        } else if parts.count == 2 {
            value = response.value(area: parts[0], key: parts[1])
        } else {
            value = nil
        }
        switch value {
        case .string(let value): return value
        case .integer(let value): return String(value)
        case .number(let value): return String(value)
        case .boolean(let value): return String(value)
        default: return id == "appearance.card-glow" ? JarvisCardGlow.primary.rawValue : ""
        }
    }

    private func options(for field: JarvisSettingsField) -> [String] {
        guard let response else { return field.options }
        let values: [String]
        if field.id.hasPrefix("roles."), field.id.hasSuffix(".reasoningEffort") {
            let parts = field.id.split(separator: ".").map(String.init)
            let role = parts[1]
            let model = draft["roles.\(role).model"] ?? initialValue(for: "roles.\(role).model")
            values = response.options["roles"]?[role]?["reasoningEffortsByModel"]?[model]?.arrayValues ?? []
        } else if field.id == "jarvis.reasoning" {
            let model = draft["jarvis.model"] ?? initialValue(for: "jarvis.model")
            values = response.options["roles"]?["chat"]?["reasoningEffortsByModel"]?[model]?.arrayValues ?? []
        } else {
            values = field.options
        }
        return values
    }

    private func roleFields(_ response: JarvisSettingsResponse) -> [JarvisSettingsField] {
        guard case .object(let roles)? = response.settings["roles"] else { return [] }
        return roles.keys.sorted().flatMap { role in
            let title = roleTitle(role)
            let modelValues = response.options["roles"]?[role]?["models"]?.arrayValues ?? []
            return [
                choice("roles.\(role).model", title, modelValues),
                choice("roles.\(role).reasoningEffort", .reasoning, []),
            ]
        }
    }

    private func roleTitle(_ role: String) -> JarvisSettingsLocalizationKey {
        switch role {
        case "chat": .roleChat
        case "vision": .roleVision
        case "research": .roleResearch
        case "image": .roleImage
        case "voice": .roleVoice
        case "embedding": .roleEmbedding
        case "codex": .roleCodex
        case "copilot": .roleCopilot
        default: .model
        }
    }

    private func loadProfileHistory() async {
        guard let client else { historyError = copy(.unavailable); return }
        do {
            profileHistory = try await client.loadProfileHistory()
            historyError = nil
        } catch {
            historyError = copy(.loadFailed)
        }
    }

    private func restoreProfile(_ entry: JarvisProfileHistoryEntry) async {
        guard let client, !readOnly, !restoringProfile else { return }
        restoringProfile = true
        defer { restoringProfile = false }
        let area = entry.field == "soul" ? "identity" : "aboutMe"
        let key = entry.field == "soul" ? "description" : "text"
        do {
            let saved = try await client.saveSettings(.init(areas: [area: [key: .string(entry.content)]]))
            onSaved(saved)
            dismiss()
        } catch {
            historyError = copy(.saveFailed)
            onFailure(error)
        }
    }

    private func save() async {
        guard let client, !readOnly, !saving, hasChanges, validDraft else { return }
        saving = true
        error = nil
        do {
            if let patch = editState?.changes {
                if detail == .appearance, let fields = patch.areas["appearance"] {
                    try JarvisNativeAppearance.shared.edit(fields, base: response)
                    try await JarvisNativeAppearance.shared.sync(client)
                } else {
                    let saved = try await client.saveSettings(patch)
                    editState = JarvisSettingsEditState(saved.settings)
                    onSaved(saved)
                }
            }
            dismiss()
        } catch {
            if detail == .appearance,
               let failure = error as? JarvisSettingsClientError, [.offline, .timedOut, .unavailable].contains(failure) {
                self.error = "Saved on this iPhone. Appearance will sync when Jarvis is online."
            } else {
                self.error = copy(.saveFailed)
            }
            onFailure(error)
        }
        saving = false
    }

    private func choice(
        _ id: String,
        _ title: JarvisSettingsLocalizationKey,
        _ options: [String]
    ) -> JarvisSettingsField {
        JarvisSettingsField(id: id, title: title, kind: .choice, options: options, maximumLength: nil)
    }

    private func text(
        _ id: String,
        _ title: JarvisSettingsLocalizationKey,
        maximumLength: Int
    ) -> JarvisSettingsField {
        JarvisSettingsField(id: id, title: title, kind: .text, options: [], maximumLength: maximumLength)
    }

    private func multiline(
        _ id: String,
        _ title: JarvisSettingsLocalizationKey,
        maximumLength: Int
    ) -> JarvisSettingsField {
        JarvisSettingsField(id: id, title: title, kind: .multiline, options: [], maximumLength: maximumLength)
    }

    private func number(
        _ id: String,
        _ title: JarvisSettingsLocalizationKey,
        integer: Bool
    ) -> JarvisSettingsField {
        JarvisSettingsField(
            id: id,
            title: title,
            kind: .number,
            options: [],
            maximumLength: integer ? 9 : 12
        )
    }

    private func toggle(_ id: String, _ title: JarvisSettingsLocalizationKey) -> JarvisSettingsField {
        JarvisSettingsField(id: id, title: title, kind: .toggle, options: [], maximumLength: nil)
    }

    private func colour(_ id: String, _ title: JarvisSettingsLocalizationKey) -> JarvisSettingsField {
        JarvisSettingsField(id: id, title: title, kind: .colour, options: [], maximumLength: nil)
    }
}

func jarvisSettingsOptionTitle(_ value: String, language: JarvisAppLanguage) -> String {
    let key: JarvisSettingsLocalizationKey? = switch value {
    case "light": .light
    case "dark": .dark
    case "system": .system
    case "concise": .concise
    case "balanced": .balanced
    case "detailed": .detailed
    case "quick": .quick
    case "standard": .standard
    case "deep": .thorough
    case "jev": .decisionJev
    case "microsoft": .decisionMicrosoft
    case "codex": .codex
    case "copilot": .copilot
    case "default": .providerDefault
    case "none": .none
    case "low": .low
    case "medium": .medium
    case "high": .high
    case "private": .privateVisibility
    case "public": .publicVisibility
    case "deliver_pr": .deliverPullRequest
    case "complete_without_deployment": .completeWithoutDeployment
    default: nil
    }
    return key.map { JarvisSettingsLocalization.string($0, language: language) } ?? value
}

private extension JarvisSettingsValue {
    var arrayValues: [String] {
        guard case .array(let values) = self else { return [] }
        return values.compactMap(\.stringValue)
    }
}
