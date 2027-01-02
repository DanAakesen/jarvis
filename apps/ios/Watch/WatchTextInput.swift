import JarvisCore
import SwiftUI
import WatchKit

/// A form row: the text on a raised row, with a Dictate ring beside it. Typing opens its own editor.
struct WatchTextInput: View {
    var title: String
    @Binding var text: String
    var multiline = false
    @State private var editing = false
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
            HStack(spacing: WatchDesignMetrics.gap) {
                Button { editing = true } label: {
                    WatchRow {
                        VStack(alignment: .leading, spacing: 2) {
                            if !text.isEmpty {
                                Text(title).watchType(.small).foregroundStyle(WatchColor.inkMuted)
                            }
                            Text(text.isEmpty ? title : text).watchType(.body)
                                .foregroundStyle(text.isEmpty ? WatchColor.inkMuted : WatchColor.ink)
                                .lineLimit(multiline ? 4 : 2)
                        }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(title)
                .accessibilityValue(text.isEmpty ? "Empty" : text)
                WatchDictateButton(title: title, text: $text, failure: $failure)
            }
            if let failure { WatchNote(text: failure, kind: .caution) }
        }
        .sheet(isPresented: $editing) {
            NavigationStack { WatchTextEditor(title: title, text: $text, multiline: multiline) }
        }
        // Typed text, or the editor open, is work the idle return must not cut off.
        .watchKeepsOpen(.editing, when: editing || !text.isEmpty)
    }
}

struct WatchTextEditor: View {
    var title: String
    @Binding var text: String
    var multiline = false
    /// Only the composer's draft: its words are private, Done hands them back, and Delete and Cancel are offered.
    var draftActions: DraftActions?
    @Environment(\.dismiss) private var dismiss
    @State private var failure: String?
    @FocusState private var focused: Bool

    struct DraftActions {
        let save: () -> Void
        let delete: () -> Void
    }

    var body: some View {
        ScrollView {
            VStack(spacing: WatchDesignMetrics.gap) {
                HStack(spacing: WatchDesignMetrics.gap) {
                    TextField(title, text: $text, axis: multiline ? .vertical : .horizontal)
                        .lineLimit(multiline ? 3...8 : 1...1)
                        .watchType(.body)
                        .focused($focused)
                        .privacySensitive(draftActions != nil)
                        .accessibilityLabel(title)
                    WatchDictateButton(title: title, text: $text, failure: $failure)
                }
                if let failure { WatchNote(text: failure, kind: .caution) }
                WatchPill(title: "Done", kind: .go) {
                    draftActions?.save()
                    dismiss()
                }
                if let draftActions {
                    WatchPill(title: "Delete", kind: .stop, identifier: "watch.draft.delete") {
                        draftActions.delete()
                        dismiss()
                    }
                }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle(title)
        .toolbar {
            if draftActions != nil {
                ToolbarItem(placement: .cancellationAction) {
                    WatchToolbarButton(icon: .xmark, label: "Cancel") { dismiss() }
                }
            }
        }
        .watchDismissOnSignOut()
        .task { await Task.yield(); focused = true }
    }
}

/// The composer's draft in the shared editor, on a copy: Done puts the words back without sending, Delete drops the
/// unsent draft, and closing any other way leaves it as it was.
struct WatchDraftEditor: View {
    let edit: WatchDraftEdit
    @EnvironmentObject private var model: WatchModel
    @State private var text: String

    init(edit: WatchDraftEdit) {
        self.edit = edit
        _text = State(initialValue: edit.text)
    }

    var body: some View {
        WatchTextEditor(title: "Message", text: $text, multiline: true,
                        draftActions: .init(save: { model.saveDraft(text, from: edit) },
                                            delete: { model.discardDraft(edit) }))
            .watchKeepsOpen(.editing, when: true)
    }
}

private struct WatchDictateButton: View {
    var title: String
    @Binding var text: String
    @Binding var failure: String?
    @State private var presenting = false

    var body: some View {
        WatchRingButton(icon: .micFill, label: "Dictate " + title, isEnabled: !presenting) { beginDictation() }
            .watchKeepsOpen(.capturing, when: presenting)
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

/// A row of choices, one selected: Today and Upcoming, Today and Tomorrow, the priorities. Each is a button at least
/// 40 pt tall, and the selected one says so to VoiceOver as well as by its fill.
struct WatchChoiceBar<Value: Hashable>: View {
    let choices: [(Value, String)]
    @Binding var selection: Value
    var compact = false
    var counts: [Value: String] = [:]

    var body: some View {
        if compact {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: WatchDesignMetrics.gap) { buttons }
                VStack(spacing: WatchDesignMetrics.gap) { buttons }
            }
        } else {
            HStack(spacing: WatchDesignMetrics.gap) { buttons }
        }
    }

    private var buttons: some View {
        ForEach(choices.indices, id: \.self) { index in
            let (value, title) = choices[index]
            let selected = selection == value
            Button { selection = value } label: {
                HStack(spacing: WatchDesignMetrics.gap) {
                    Text(title).watchType(.pill).lineLimit(1).minimumScaleFactor(0.7)
                    if let count = counts[value] {
                        Text(count).watchType(.label)
                    }
                }
                .foregroundStyle(selected ? WatchColor.onAccent : WatchColor.ink)
                .padding(.horizontal, WatchDesignMetrics.rowPaddingHorizontal)
                .frame(maxWidth: .infinity, minHeight: WatchDesignMetrics.pillHeight)
                .background(selected ? WatchColor.accent : WatchColor.fillControl, in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityValue(counts[value].map { "\($0) open tasks" } ?? "")
            .accessibilityAddTraits(selected ? .isSelected : [])
        }
    }
}
