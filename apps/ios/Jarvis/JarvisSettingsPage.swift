import JarvisCore
import SwiftUI

/// Builds the in-place rows for one saved setting from its dotted path. Every row reads `pending ?? saved` and
/// writes through the save model, so nothing is sent for an unchanged value and a typed value is never lost.
@MainActor
struct JarvisSettingsFields {
    let model: JarvisSettingsSaveModel
    var language: JarvisAppLanguage = .default

    private func optionTitle(_ value: String) -> String {
        jarvisSettingsOptionTitle(value, language: language)
    }

    private func withCurrent(_ options: [String], _ current: String) -> [String] {
        options.contains(current) || current.isEmpty ? options : [current] + options
    }

    @ViewBuilder func toggle(_ title: String, note: String? = nil, path: String, divider: Bool = true) -> some View {
        if let current = model.bool(path) {
            JarvisSettingsSwitchRow(
                title: title, note: note,
                isOn: Binding(get: { model.bool(path) ?? current }, set: { model.set(path, .boolean($0)) }),
                isUnsaved: model.isUnsaved(path), isDisabled: !model.canEdit, showsDivider: divider,
                identifier: "settings.\(path)"
            )
        }
    }

    @ViewBuilder func choice(
        _ title: String, note: String? = nil, path: String, options: [String], divider: Bool = true
    ) -> some View {
        if let current = model.string(path) {
            let all = withCurrent(options, current)
            let short = all.count <= 4 && all.allSatisfy { optionTitle($0).count <= 12 }
            if short {
                JarvisSettingsChoiceRow(
                    title: title, note: note,
                    options: all.map { ($0, optionTitle($0)) }, selection: current,
                    isUnsaved: model.isUnsaved(path), isDisabled: !model.canEdit, showsDivider: divider,
                    identifier: "settings.\(path)"
                ) { model.set(path, .string($0)) }
            } else {
                JarvisSettingsDropdownRow(
                    title: title, note: note,
                    options: all.map { .init(id: $0, title: optionTitle($0)) }, selection: current,
                    isUnsaved: model.isUnsaved(path), isDisabled: !model.canEdit, showsDivider: divider,
                    identifier: "settings.\(path)"
                ) { model.set(path, .string($0)) }
            }
        }
    }

    @ViewBuilder func dropdown(
        _ title: String, note: String? = nil, path: String, options: [String], divider: Bool = true
    ) -> some View {
        if let current = model.string(path) {
            JarvisSettingsDropdownRow(
                title: title, note: note,
                options: withCurrent(options, current).map { .init(id: $0, title: optionTitle($0)) }, selection: current,
                isUnsaved: model.isUnsaved(path), isDisabled: !model.canEdit, showsDivider: divider,
                identifier: "settings.\(path)"
            ) { model.set(path, .string($0)) }
        }
    }

    @ViewBuilder func text(
        _ title: String, path: String, limit: Int, multiline: Bool = false, placeholder: String = "", divider: Bool = true
    ) -> some View {
        let current = model.string(path) ?? ""
        JarvisSettingsTextRow(
            title: title, text: current, placeholder: placeholder, limit: limit, multiline: multiline,
            error: JarvisSettingsInput.problem(path: path, value: .string(current)).map { JarvisSettingsCopy.message($0) },
            isUnsaved: model.isUnsaved(path), isDisabled: !model.canEdit, showsDivider: divider,
            identifier: "settings.\(path)",
            awaitsEmptyConfirmation: model.isAwaitingEmpty(path),
            onChange: { model.set(path, .string($0), timing: .staged) },
            onCommit: { model.commit(path) },
            onConfirmEmpty: { model.confirmEmpty(path) },
            onKeep: { model.discard(path) },
            isKept: model.keptText.contains(path),
            onEmptyNow: { model.emptyNow(path) },
            onDismissKept: { model.dismissKept(path) }
        )
    }

    @ViewBuilder func stepper(
        _ title: String, note: String? = nil, path: String, range: ClosedRange<Int>, divider: Bool = true
    ) -> some View {
        if let current = model.value(path)?.integerValue {
            JarvisSettingsStepperRow(
                title: title, note: note, value: current, range: range,
                isUnsaved: model.isUnsaved(path), isDisabled: !model.canEdit, showsDivider: divider,
                identifier: "settings.\(path)"
            ) { model.set(path, .integer($0), timing: .afterPause) }
        }
    }

    @ViewBuilder func slider(
        _ title: String, note: String? = nil, path: String, range: ClosedRange<Double>, step: Double,
        digits: Int, divider: Bool = true
    ) -> some View {
        if let current = model.number(path) {
            JarvisSettingsSliderRow(
                title: title, note: note, value: current, range: range, step: step, fractionDigits: digits,
                isUnsaved: model.isUnsaved(path), isDisabled: !model.canEdit, showsDivider: divider,
                identifier: "settings.\(path)"
            ) { model.set(path, .number((($0 / step).rounded() * step * 1000).rounded() / 1000), timing: .now) }
        }
    }

    @ViewBuilder func number(
        _ title: String, note: String? = nil, path: String, range: ClosedRange<Double>, integer: Bool = true,
        divider: Bool = true
    ) -> some View {
        if let current = model.value(path), current != .null {
            JarvisSettingsNumberRow(
                title: title, note: note, value: current, range: range, isInteger: integer,
                isUnsaved: model.isUnsaved(path), isDisabled: !model.canEdit, showsDivider: divider,
                identifier: "settings.\(path)",
                onChange: { model.set(path, $0, timing: .staged) },
                onCommit: { model.commit(path) },
                onInvalid: { model.discard(path) }
            )
        }
    }
}

/// The shared pushed page: a scrolling body, a status line, and the floating bottom bar with Back and Undo.
struct JarvisSettingsPage<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var model: JarvisSettingsSaveModel?
    var tag: String?
    var onLeave: () -> Void = {}
    @ViewBuilder let content: () -> Content

    var body: some View {
        ScrollView {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                if let model { JarvisSettingsStatusLine(model: model, tag: tag) }
                content()
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.bottom, .large)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let model, model.undoSteps != nil {
                JarvisToast(text: "Saved.", systemImage: "checkmark", actionTitle: JarvisSettingsCopy.undo) { model.undoLast() }
                    .jarvisPadding(.horizontal, .large)
                    .transition(.opacity)
            }
        }
        .jarvisPageHeader {
            JarvisPageHeader(
                title: title, language: .default,
                leading: AnyView(JarvisIconButton(
                    title: JarvisSettingsCopy.back, systemImage: "chevron.left", identifier: "settings.back"
                ) { dismiss() })
            ) {
                if let model, model.undoSteps != nil {
                    JarvisIconButton(title: JarvisSettingsCopy.undo, systemImage: "arrow.uturn.backward",
                                     identifier: "settings.undo") { model.undoLast() }
                }
            }
        }
        .jarvisPageBackground()
        .jarvisSwipeBack()
        .toolbar(.hidden, for: .navigationBar)
        .navigationBarBackButtonHidden()
        .onDisappear {
            model?.flush()
            onLeave()
        }
        .onChange(of: scenePhase) { _, phase in
            // Only the background saves a staged value: a banner or Notification Centre only makes the app inactive.
            if phase == .background { model?.flush() }
        }
        .jarvisMotion(.base, value: model?.undoSteps != nil)
    }
}

/// A titled group of rows on one surface.
struct JarvisSettingsGroupPanel<Content: View>: View {
    let title: String
    var note: String?
    @ViewBuilder let content: () -> Content
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
            if !title.isEmpty { JarvisGroupHeading(title: title) }
            if let note {
                Text(note)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .jarvisPadding(.horizontal, .xSmall)
            }
            JarvisPanel(isFlush: true) { content() }
        }
    }
}
