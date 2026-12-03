import JarvisCore
import SwiftUI

struct JarvisXWatchSettingsView: View {
    let client: JarvisSettingsClient?
    let readOnly: Bool
    let onSaved: (JarvisSettingsResponse) -> Void
    let onFailure: (Error) -> Void

    @State private var watches: [JarvisXWatch]?
    @State private var usage: JarvisXWatchUsage?
    @State private var usageFailed = false
    @State private var loadError: String?
    @State private var selection: JarvisXWatch?
    @State private var refreshID = 0

    var body: some View {
        JarvisForm {
            if let watches {
                Section {
                    ForEach(watches) { watch in
                        Button { selection = watch } label: {
                            VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
                                if let handle = watch.handle { Text("@\(handle)").font(.headline) }
                                Text(watch.interest).foregroundStyle(.primary)
                                Text(watch.enabled ? (watch.delivery == .push ? "Inbox and notification" : "Inbox") : "Paused")
                                    .font(.subheadline).foregroundStyle(.secondary)
                                if let usage {
                                    let entry = usage.watches.first { $0.id == watch.id }
                                    let cost = (entry?.estimatedUsd ?? 0).formatted(.currency(code: "USD").precision(.fractionLength(2...5)))
                                    Text("\(usage.month) · \(entry?.postReads ?? 0) post reads · \(cost) estimated")
                                        .font(.footnote).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("settings.xWatch.\(watch.id)")
                    }
                    JarvisLabelledButton(title: "Add person or topic", systemImage: "plus",
                        identifier: "settings.xWatch.add", isDisabled: readOnly || client == nil || watches.count >= 50) {
                        selection = JarvisXWatch()
                    }
                    if watches.count >= 50 { Text("You can follow up to 50 people and topics. Remove one to add another.").font(.footnote) }
                }
                if usageFailed {
                    Section {
                        Text("Monthly usage is unavailable.").foregroundStyle(.secondary)
                        Button("Retry usage") { Task { await loadUsage() } }
                    }
                }
            } else if let loadError {
                Section {
                    Text(loadError)
                    Button("Retry") { refreshID += 1 }
                }
            } else {
                ProgressView("Loading people and topics")
            }
        }
        .navigationTitle("People and topics on X")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: refreshID) {
            guard let client else { loadError = "Connect to Jarvis to load your people and topics."; return }
            do {
                watches = try await client.loadSettings().xWatchlist().watches
                loadError = nil
                await loadUsage()
            } catch {
                guard !Task.isCancelled else { return }
                loadError = watchError(error, saving: false)
                onFailure(error)
            }
        }
        .sheet(item: $selection) { selected in
            if let client, let watches {
                JarvisXWatchEditor(client: client, original: selected, watches: watches, readOnly: readOnly,
                    onUpdate: { fresh, updated in
                        self.watches = updated
                        onSaved(fresh)
                    }, onFailure: onFailure)
            }
        }
    }

    private func loadUsage() async {
        guard let client else { return }
        do {
            usage = try await client.loadXWatchUsage()
            usageFailed = false
        } catch {
            guard !Task.isCancelled else { return }
            usageFailed = true
        }
    }
}

private struct JarvisXWatchEditor: View {
    @Environment(\.dismiss) private var dismiss
    let client: JarvisSettingsClient
    let original: JarvisXWatch
    @State private var isNew: Bool
    let readOnly: Bool
    let onUpdate: (JarvisSettingsResponse, [JarvisXWatch]) -> Void
    let onFailure: (Error) -> Void

    @State private var watches: [JarvisXWatch]
    @State private var person: Bool
    @State private var handle: String
    @State private var draft: JarvisXWatch
    @State private var working = false
    @State private var confirmRemove = false
    @State private var mustRefresh = false
    @State private var errorMessage: String?

    init(client: JarvisSettingsClient, original: JarvisXWatch, watches: [JarvisXWatch], readOnly: Bool,
         onUpdate: @escaping (JarvisSettingsResponse, [JarvisXWatch]) -> Void, onFailure: @escaping (Error) -> Void) {
        self.client = client
        self.original = original
        _isNew = State(initialValue: !watches.contains { $0.id == original.id })
        self.readOnly = readOnly
        self.onUpdate = onUpdate
        self.onFailure = onFailure
        _watches = State(initialValue: watches)
        _person = State(initialValue: original.handle != nil)
        _handle = State(initialValue: original.handle.map { "@" + $0 } ?? "")
        _draft = State(initialValue: original)
    }

    private var edited: JarvisXWatch? {
        var watch = draft
        guard let interest = JarvisXWatch.normalizedInterest(draft.interest) else { return nil }
        watch.interest = interest
        watch.handle = person ? JarvisXWatch.normalizedHandle(handle) : nil
        return person && watch.handle == nil ? nil : watch
    }

    var body: some View {
        NavigationStack {
            JarvisForm {
                if let errorMessage {
                    Section {
                        Text(errorMessage).accessibilityIdentifier("settings.xWatch.error")
                        if mustRefresh { Button("Reload people and topics") { Task { await reloadAfterConflict() } } }
                    }
                }
                Section {
                    Picker("Follow", selection: $person) { Text("Person").tag(true); Text("Topic").tag(false) }
                        .pickerStyle(.segmented)
                    if person {
                        TextField("@handle", text: $handle).textInputAutocapitalization(.never)
                            .autocorrectionDisabled().accessibilityLabel("X handle")
                        if !handle.isEmpty, JarvisXWatch.normalizedHandle(handle) == nil {
                            Text("Use 1–15 letters, numbers or underscores.").font(.footnote)
                        }
                    }
                    JarvisSettingsTextField(title: "What should Jarvis look for?", text: $draft.interest,
                        identifier: "settings.xWatch.interest", multiline: true)
                    if !draft.interest.isEmpty && JarvisXWatch.normalizedInterest(draft.interest) == nil {
                        Text("Use one phrase with a letter or number, up to 240 characters.").font(.footnote)
                    }
                } footer: {
                    if !person { Text("Broad topics can match more posts and increase X costs.") }
                }
                Section("How should Jarvis tell me?") {
                    Picker("Delivery", selection: $draft.delivery) {
                        Text("Add to Jarvis inbox").tag(JarvisXWatch.Delivery.inbox)
                        Text("Add to inbox and notify me").tag(JarvisXWatch.Delivery.push)
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                }
                Section {
                    Toggle("Follow updates", isOn: $draft.enabled).tint(JarvisDesignTokens.primaryAccent)
                }
                if !isNew {
                    Button("Remove", role: .destructive) { confirmRemove = true }
                        .disabled(mustRefresh)
                }
            }
            .disabled(working || readOnly)
            .navigationTitle(isNew ? "Add person or topic" : (person ? "Edit person" : "Edit topic"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(working) }
                ToolbarItem(placement: .confirmationAction) {
                    JarvisSheetConfirmButton(title: "Save", isWorking: working,
                        isDisabled: readOnly || mustRefresh || edited == nil || edited == original) {
                        Task { await save(removing: false) }
                    }
                }.sharedBackgroundVisibility(.hidden)
            }
            .confirmationDialog(original.handle == nil ? "Remove this topic?" : "Remove this person?", isPresented: $confirmRemove, titleVisibility: .visible) {
                Button("Remove", role: .destructive) { Task { await save(removing: true) } }
                Button("Cancel", role: .cancel) {}
            }
        }
        .interactiveDismissDisabled(working)
    }

    private func save(removing: Bool) async {
        guard !working, !readOnly, !mustRefresh else { return }
        var next = watches
        if removing {
            next.removeAll { $0.id == original.id }
        } else if let edited {
            if let index = next.firstIndex(where: { $0.id == original.id }) {
                next[index] = edited.applyingChanges(from: original, to: next[index])
            } else { next.append(edited) }
        } else { return }
        working = true
        defer { working = false }
        do {
            let response = try await client.saveXWatches(next, expected: watches)
            onUpdate(response, try response.xWatchlist().watches)
            dismiss()
        } catch JarvisSettingsClientError.conflict {
            mustRefresh = true
            await reloadAfterConflict()
        } catch {
            errorMessage = watchError(error, saving: true)
            onFailure(error)
        }
    }

    private func reloadAfterConflict() async {
        do {
            let fresh = try await client.loadSettings()
            watches = try fresh.xWatchlist().watches
            onUpdate(fresh, watches)
            mustRefresh = false
            if !isNew && !watches.contains(where: { $0.id == original.id }) {
                errorMessage = "This entry was removed on another device. Save to add it again, or cancel."
            } else {
                errorMessage = "Your people and topics changed on another device. Review your edits and try again."
            }
        } catch {
            mustRefresh = true
            errorMessage = "Your people and topics changed. Reload them to save your edits."
            onFailure(error)
        }
    }
}

private func watchError(_ error: Error, saving: Bool) -> String {
    switch error as? JarvisSettingsClientError {
    case .signInRequired, .notOwner, .httpStatus(403): "Sign in as the owner to manage people and topics on X."
    case .offline, .timedOut: "Couldn't reach Jarvis. Check your connection and try again."
    case .invalidRequest, .httpStatus(400): "Check the handle and include a specific subject or phrase for Jarvis to look for."
    default: saving ? "Couldn't save your changes. Your edits are still here." : "Couldn't load people and topics on X. Try again."
    }
}
