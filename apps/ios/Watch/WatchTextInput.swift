import JarvisCore
import SwiftUI
import WatchKit

/// Compact form row; native typing opens in its own editor instead of nesting field chrome in a List.
struct WatchTextInput: View {
    var title: String
    @Binding var text: String
    var multiline = false
    var alignment: VerticalAlignment = .center
    var minimumMultilineHeight: CGFloat = 90
    @State private var editing = false
    @State private var failure: String?
    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
            HStack(alignment: alignment, spacing: 6) {
                Button { editing = true } label: {
                    JarvisThemeVStack(alignment: .leading, spacing: .xxSmall) {
                        if !text.isEmpty { Text(title).font(.caption).foregroundStyle(JarvisTextTone.secondary.style) }
                        Text(text.isEmpty ? title : text).font(.body).lineLimit(multiline ? nil : 2)
                            .jarvisThemeFrame(maxWidth: .infinity, minHeight: multiline ? minimumMultilineHeight : 38, alignment: .topLeading)
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityLabel(title)
                    .accessibilityValue(text.isEmpty ? "Empty" : text)
                WatchDictateButton(title: title, text: $text, failure: $failure)
            }
            if let failure { Text(failure).font(.caption).foregroundStyle(JarvisTextTone.secondary.style) }
        }
        .sheet(isPresented: $editing) { NavigationStack { WatchTextEditor(title: title, text: $text, multiline: multiline) } }
    }
}

struct WatchTextEditor: View {
    var title: String
    @Binding var text: String
    var multiline = false
    @Environment(\.dismiss) private var dismiss
    @State private var failure: String?
    @FocusState private var focused: Bool
    var body: some View {
        JarvisThemeVStack(spacing: .small) {
            JarvisThemeHStack(spacing: .compact) {
                TextField(title, text: $text, axis: multiline ? .vertical : .horizontal)
                    .lineLimit(multiline ? 3...8 : 1...1)
                    .font(.body).focused($focused).accessibilityLabel(title)
                WatchDictateButton(title: title, text: $text, failure: $failure)
            }
            if let failure { Text(failure).font(.caption) }
            Button("Done") { dismiss() }
        }.navigationTitle(title)
            .task { await Task.yield(); focused = true }
    }
}

private struct WatchDictateButton: View {
    var title: String
    @Binding var text: String
    @Binding var failure: String?
    @State private var presenting = false
    var body: some View {
        Button { beginDictation() } label: {
            JarvisIcon(.micFill).jarvisThemeFrame(width: 32, height: 38)
        }.buttonStyle(.plain).foregroundStyle(JarvisPalette.shared.primaryDarkColor)
            .disabled(presenting).accessibilityLabel("Dictate " + title)
    }
    private func beginDictation() {
        guard !presenting, let controller = WKExtension.shared().visibleInterfaceController else {
            failure = "Tap the field to type or dictate."; return
        }
        presenting = true; failure = nil
        controller.presentTextInputController(withSuggestions: nil, allowedInputMode: .plain) { values in
            Task { @MainActor in
                presenting = false
                guard let value = values?.first as? String, !value.isEmpty else { return }
                text = text.isEmpty ? value : text + " " + value
            }
        }
    }
}

struct WatchCountPicker: View {
    var title: String
    @Binding var value: Int
    var range: ClosedRange<Int> = 1...100
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        JarvisThemeVStack(spacing: .small) {
            Picker(title, selection: $value) {
                ForEach(range, id: \.self) { number in
                    Text(number.formatted()).font(.title2).tag(number)
                }
            }.pickerStyle(.wheel).labelsHidden().jarvisThemeFrame(height: 110)
                .accessibilityLabel(title)
            Button("Done") { dismiss() }
        }.navigationTitle(title)
            .watchCaptureReady("new-lift")
    }
}

struct WatchWeightEditor: View {
    @Binding var kilograms: Double
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool
    var body: some View {
        JarvisThemeVStack(spacing: .small) {
            TextField("Weight (kg)", value: $kilograms, format: .number)
                .font(.body).focused($focused).accessibilityLabel("Weight in kilograms")
            Button("Done") { dismiss() }
        }.navigationTitle("Weight (kg)")
            .task { await Task.yield(); focused = true }
    }
}

struct WatchAddButton: View {
    var title: String
    var action: () -> Void
    var body: some View {
        Button(action: action) { JarvisIcon(.plus).font(.title3).jarvisThemeFrame(width: 44, height: 44) }
            .buttonStyle(.plain).foregroundStyle(JarvisPalette.shared.primaryDarkColor).accessibilityLabel(title)
    }
}

struct WatchChoiceBar<Value: Hashable>: View {
    @Environment(\.jarvisTheme) private var theme
    let choices: [(Value, String)]
    @Binding var selection: Value
    var compact = false
    var counts: [Value: String] = [:]
    var body: some View {
        if compact {
            ViewThatFits(in: .horizontal) {
                JarvisThemeHStack(spacing: .xSmall) { buttons }
                JarvisThemeVStack(spacing: .xSmall) { buttons }
            }
        } else {
            JarvisThemeHStack(spacing: .xSmall) { buttons }
        }
    }

    private var buttons: some View {
        ForEach(choices.indices, id: \.self) { index in
            let (value, title) = choices[index]
            Button { selection = value } label: {
                JarvisThemeHStack(spacing: .xSmall) {
                    if compact {
                        Text(title).fixedSize(horizontal: true, vertical: false)
                    } else {
                        Text(title)
                    }
                    if let count = counts[value] {
                        Text(count).font(.caption2).monospacedDigit()
                            .jarvisThemePadding(.horizontal, points: 5).jarvisPadding(.vertical, .xxSmall)
                            .background(JarvisPalette.shared.primaryDarkColor.opacity(0.18), in: Capsule())
                    }
                }
                .font(.system(compact ? .caption : .body, design: .rounded, weight: .semibold))
                .jarvisThemeFrame(maxWidth: .infinity, minHeight: compact ? 44 : 40)
                .contentShape(Rectangle())
                .background {
                    JarvisThemeRoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(selection == value ? theme.material.watchSolidFallback : .clear)
                }
            }.buttonStyle(.plain)
                .foregroundStyle(selection == value ? JarvisPalette.shared.primaryDarkColor : JarvisPalette.shared.secondaryDarkColor)
                .accessibilityLabel(title)
                .accessibilityValue(counts[value].map { "\($0) open tasks" } ?? "")
                .accessibilityAddTraits(selection == value ? .isSelected : [])
        }
    }
}
