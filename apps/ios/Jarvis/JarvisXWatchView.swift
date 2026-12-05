import JarvisCore
import SwiftUI

struct JarvisXWatchView: View {
    @Environment(\.dismiss) private var dismiss
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage

    @State private var watches: [JarvisXWatch]?
    @State private var usage: JarvisXWatchUsage?
    @State private var usageFailed = false
    @State private var loadError: String?
    @State private var selection: JarvisXWatch?
    @State private var refreshID = 0

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: JarvisDesignTokens.healthSectionSpacing) {
                content
            }
            .padding(.horizontal, JarvisSwiftUITheme.baseline.spacing.large)
            .padding(.bottom, JarvisDesignTokens.healthSectionSpacing)
        }
        .jarvisPageHeader {
            JarvisPageHeader(title: "People and topics on X", language: language, leading: AnyView(
                JarvisIconButton(title: "Back to Proactive", systemImage: "chevron.left",
                    identifier: "proactive.xWatch.back") { dismiss() }
            )) {}
        }
        .jarvisPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task(id: refreshID) { await load() }
        .sheet(item: $selection) { selected in
            if let client, let watches {
                JarvisXWatchEditor(client: client, original: selected, watches: watches) { updated in
                    self.watches = updated
                }
            }
        }
    }

    @ViewBuilder private var content: some View {
        if let watches {
            JarvisLabelledButton(title: "Add person or topic", systemImage: "plus",
                identifier: "proactive.xWatch.add", isDisabled: watches.count >= 50, isEmphasised: true) {
                selection = JarvisXWatch()
            }
            if watches.count >= 50 {
                Text("Remove an entry to add another. The limit is 50.").font(.footnote).foregroundStyle(.secondary)
            }
            if watches.isEmpty {
                JarvisInsightsCard {
                    Text("People and topics you add will appear here.").foregroundStyle(.secondary)
                }
            } else {
                JarvisRowGroup {
                    ForEach(watches) { watch in
                        if watch.id != watches.first?.id {
                            Divider().padding(.horizontal, JarvisSwiftUITheme.baseline.spacing.large)
                        }
                        watchRow(watch)
                    }
                }
                JarvisInsightsDisclosure(title: "Monthly X usage") { usageDetails(watches) }
            }
        } else if let loadError {
            JarvisInsightsCard {
                Text(loadError)
                JarvisLabelledButton(title: "Retry", systemImage: "arrow.clockwise") {
                    self.loadError = nil
                    refreshID += 1
                }
            }
        } else {
            JarvisLoadingView(title: "Loading people and topics", size: .inline)
        }
    }

    private func watchRow(_ watch: JarvisXWatch) -> some View {
        JarvisRowButton(identifier: "proactive.xWatch.\(watch.id)", action: { selection = watch }) {
            HStack(alignment: .center, spacing: JarvisSwiftUITheme.baseline.spacing.medium) {
                Image(systemName: watch.handle == nil ? "number" : "at")
                    .foregroundStyle(JarvisDesignTokens.primaryAccent)
                    .frame(width: 24)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: JarvisSwiftUITheme.baseline.spacing.xSmall) {
                    Text(watch.handle.map { "@\($0)" } ?? watch.interest).font(.headline)
                    if watch.handle != nil { Text(watch.interest).font(.subheadline) }
                    Label(watch.enabled ? (watch.delivery == .push ? "Inbox + phone notification" : "Inbox only") : "Paused",
                        systemImage: watch.enabled ? (watch.delivery == .push ? "bell" : "tray") : "pause.circle")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary).accessibilityHidden(true)
            }
            .foregroundStyle(.primary)
            .padding(.horizontal, JarvisSwiftUITheme.baseline.spacing.large)
            .padding(.vertical, JarvisSwiftUITheme.baseline.spacing.listRowVertical)
        }
    }

    @ViewBuilder private func usageDetails(_ watches: [JarvisXWatch]) -> some View {
        if let usage {
            Text(usage.month).font(.footnote).foregroundStyle(.secondary)
            ForEach(watches) { watch in
                let entry = usage.watches.first { $0.id == watch.id }
                let reads = entry?.postReads ?? 0
                let cost = (entry?.estimatedUsd ?? 0).formatted(.currency(code: "USD").precision(.fractionLength(2...5)))
                VStack(alignment: .leading, spacing: JarvisSwiftUITheme.baseline.spacing.xSmall) {
                    Text(watch.handle.map { "@\($0) · \(watch.interest)" } ?? watch.interest)
                        .font(.subheadline)
                    Text(reads == 1 ? "1 post read · \(cost) estimated" : "\(reads) post reads · \(cost) estimated")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
        if usageFailed {
            Text(usage == nil ? "Monthly usage is unavailable." : "Couldn't refresh monthly usage.")
                .font(.footnote).foregroundStyle(.secondary)
            JarvisLabelledButton(title: "Retry usage", systemImage: "arrow.clockwise") {
                usageFailed = false
                Task { await loadUsage() }
            }
        } else if usage == nil {
            JarvisLoadingView(title: "Loading monthly usage", size: .inline)
        }
    }

    private func load() async {
        guard let client else { loadError = "Connect to Jarvis to load your people and topics."; return }
        do {
            let fresh = try await client.loadSettings().xWatchlist().watches
            guard !Task.isCancelled else { return }
            watches = fresh
            loadError = nil
            await loadUsage()
        } catch {
            guard !Task.isCancelled else { return }
            loadError = watchError(error, saving: false)
        }
    }

    private func loadUsage() async {
        guard let client else { return }
        do {
            let fresh = try await client.loadXWatchUsage()
            guard !Task.isCancelled else { return }
            usage = fresh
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
    let onUpdate: ([JarvisXWatch]) -> Void

    @State private var watches: [JarvisXWatch]
    @State private var person: Bool
    @State private var handle: String
    @State private var draft: JarvisXWatch
    @State private var working = false
    @State private var confirmRemove = false
    @State private var mustRefresh = false
    @State private var readOnly = false
    @State private var errorMessage: String?

    init(client: JarvisSettingsClient, original: JarvisXWatch, watches: [JarvisXWatch],
         onUpdate: @escaping ([JarvisXWatch]) -> Void) {
        self.client = client
        self.original = original
        _isNew = State(initialValue: !watches.contains { $0.id == original.id })
        self.onUpdate = onUpdate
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
            ScrollView {
                VStack(alignment: .leading, spacing: JarvisDesignTokens.healthSectionSpacing) {
                    if let errorMessage {
                        JarvisInsightsCard {
                            Text(errorMessage).accessibilityIdentifier("proactive.xWatch.error")
                            if mustRefresh && !readOnly {
                                JarvisLabelledButton(title: "Reload people and topics", systemImage: "arrow.clockwise") {
                                    Task { await reloadAfterConflict() }
                                }
                            }
                        }
                    }
                    matchCard
                    deliveryCard
                    if !isNew {
                        JarvisLabelledButton(title: "Remove entry", systemImage: "trash", isDisabled: mustRefresh,
                            isDestructive: true) { confirmRemove = true }
                    }
                }
                .padding(JarvisSwiftUITheme.baseline.spacing.large)
            }
            .scrollDismissesKeyboard(.interactively)
            .disabled(working || readOnly)
            .jarvisPageBackground()
            .navigationTitle(isNew ? "Add person or topic" : (person ? "Edit person" : "Edit topic"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    JarvisSheetCloseButton(title: "Cancel", isDisabled: working) { dismiss() }
                }.sharedBackgroundVisibility(.hidden)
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

    private var matchCard: some View {
        JarvisInsightsCard(title: "What to look for") {
            JarvisSegmentedBar(title: "Watch type", identifierPrefix: "proactive.xWatch.type",
                items: [.init(tag: true, title: "Person"), .init(tag: false, title: "Topic")], selection: $person)
            if person {
                VStack(alignment: .leading, spacing: JarvisSwiftUITheme.baseline.spacing.xSmall) {
                    Text("X handle").font(.subheadline.weight(.semibold))
                    TextField("X handle", text: $handle, prompt: Text("@handle"))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .frame(minHeight: JarvisDesignTokens.controlMinimumHeight, alignment: .leading)
                        .accessibilityIdentifier("proactive.xWatch.handle")
                    if !handle.isEmpty, JarvisXWatch.normalizedHandle(handle) == nil {
                        Text("Use 1–15 letters, numbers or underscores.").font(.footnote).foregroundStyle(.secondary)
                    }
                }
                Divider()
            }
            VStack(alignment: .leading, spacing: JarvisSwiftUITheme.baseline.spacing.xSmall) {
                Text("What matters").font(.subheadline.weight(.semibold))
                TextField("What matters", text: $draft.interest,
                    prompt: Text("e.g. Codex usage resets"), axis: .vertical)
                    .lineLimit(1...4)
                    .frame(minHeight: JarvisDesignTokens.controlMinimumHeight, alignment: .leading)
                    .accessibilityIdentifier("proactive.xWatch.interest")
                if !draft.interest.isEmpty && JarvisXWatch.normalizedInterest(draft.interest) == nil {
                    Text("Use one phrase with a letter or number, up to 240 characters.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            if !person {
                Text("Specific topics limit how many posts X charges you to read.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    private var deliveryCard: some View {
        JarvisInsightsCard(title: "Delivery") {
            deliveryRow("Inbox only", symbol: "tray", choice: .inbox)
            deliveryRow("Inbox + phone notification", symbol: "bell", choice: .push)
            Divider()
            Toggle("Follow updates", isOn: $draft.enabled).tint(JarvisDesignTokens.primaryAccent)
                .frame(minHeight: JarvisDesignTokens.controlMinimumHeight)
        }
    }

    private func deliveryRow(_ title: String, symbol: String, choice: JarvisXWatch.Delivery) -> some View {
        JarvisRowButton(identifier: "proactive.xWatch.delivery.\(choice.rawValue)",
            action: { draft.delivery = choice }) {
            HStack(spacing: JarvisSwiftUITheme.baseline.spacing.medium) {
                Label(title, systemImage: symbol)
                Spacer(minLength: 0)
                if draft.delivery == choice {
                    Image(systemName: "checkmark").foregroundStyle(JarvisDesignTokens.primaryAccent)
                        .accessibilityHidden(true)
                }
            }
            .foregroundStyle(.primary)
        }
        .accessibilityAddTraits(draft.delivery == choice ? .isSelected : [])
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
            onUpdate(try response.xWatchlist().watches)
            await JarvisAppCache.invalidate(.settings)
            dismiss()
        } catch JarvisSettingsClientError.conflict {
            mustRefresh = true
            await reloadAfterConflict()
        } catch {
            errorMessage = watchError(error, saving: true)
            readOnly = isXWatchAuthorizationError(error)
        }
    }

    private func reloadAfterConflict() async {
        do {
            let fresh = try await client.loadSettings()
            watches = try fresh.xWatchlist().watches
            onUpdate(watches)
            await JarvisAppCache.invalidate(.settings)
            mustRefresh = false
            if !isNew && !watches.contains(where: { $0.id == original.id }) {
                errorMessage = "This entry was removed on another device. Save to add it again, or cancel."
            } else {
                errorMessage = "Your people and topics changed on another device. Review your edits and try again."
            }
        } catch {
            mustRefresh = true
            readOnly = isXWatchAuthorizationError(error)
            errorMessage = readOnly ? watchError(error, saving: false) :
                "Your people and topics changed. Reload them to save your edits."
        }
    }
}

private func isXWatchAuthorizationError(_ error: Error) -> Bool {
    guard let error = error as? JarvisSettingsClientError else { return false }
    return error == .signInRequired || error == .notOwner || error == .httpStatus(403)
}

private func watchError(_ error: Error, saving: Bool) -> String {
    switch error as? JarvisSettingsClientError {
    case .signInRequired, .notOwner, .httpStatus(403): "Sign in as the owner to manage people and topics on X."
    case .offline, .timedOut: "Couldn't reach Jarvis. Check your connection and try again."
    case .invalidRequest, .httpStatus(400): "Check the handle and include a specific subject or phrase for Jarvis to look for."
    default: saving ? "Couldn't save your changes. Your edits are still here." : "Couldn't load people and topics on X. Try again."
    }
}
