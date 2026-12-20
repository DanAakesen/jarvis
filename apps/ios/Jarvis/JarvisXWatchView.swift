import JarvisCore
import SwiftUI

struct JarvisXWatchView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisTheme) private var theme
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage

    @State private var watches: [JarvisXWatch]?
    @State private var ranked = false
    @State private var usage: JarvisXWatchUsage?
    @State private var usageFailed = false
    @State private var loadError: String?
    @State private var selection: JarvisXWatch?
    @State private var refreshID = 0

    var body: some View {
        JarvisScrollPageScaffold(
            title: "X updates",
            language: language,
            leading: AnyView(JarvisIconButton(
                title: "Back to Proactive",
                systemImage: "chevron.left",
                identifier: "proactive.xWatch.back"
            ) { dismiss() }),
            actions: {
                JarvisIconButton(title: "Add person or topic", systemImage: "plus",
                    identifier: "proactive.xWatch.add", isDisabled: watches.map { $0.count >= 50 } ?? true) {
                    selection = JarvisXWatch(priority: ranked ? .normal : nil)
                }
            }
        ) {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                content
            }
            .padding(.horizontal)
            .jarvisPadding(.bottom, .large)
        }
        .task(id: refreshID) { await load() }
        .sheet(item: $selection) { selected in
            if let client, let watches {
                JarvisXWatchEditor(client: client, original: selected, watches: watches, ranked: ranked,
                                   onRanked: { ranked = $0 }) { updated in
                    self.watches = updated
                }
            }
        }
    }

    @ViewBuilder private var content: some View {
        if let watches {
            if watches.count >= 50 {
                Text("Remove an entry to add another. The limit is 50.").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            }
            if !ranked {
                Text("This Jarvis server does not support watch priorities yet, so they cannot be shown or changed here. Your other edits still save.")
                    .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            }
            if watches.isEmpty {
                JarvisInsightsCard {
                    Text("People and topics you add will appear here.").foregroundStyle(JarvisTextTone.secondary.style)
                }
            } else {
                JarvisRowGroup {
                    ForEach(watches) { watch in
                        if watch.id != watches.first?.id {
                            Divider().jarvisPadding(.horizontal, .large)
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
            JarvisThemeHStack(alignment: .firstTextBaseline, spacing: .medium) {
                JarvisIcon(watch.handle == nil ? .number : .at)
                    .foregroundStyle(JarvisPalette.shared.primaryColor)
                    .frame(width: theme.spacing.large)
                    .accessibilityHidden(true)
                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    Text(watch.handle.map { "@\($0)" } ?? interestPreview(watch))
                        .font(JarvisFont.font(.heading)).lineLimit(2)
                    if watch.handle != nil {
                        Text(interestPreview(watch)).font(JarvisFont.font(.bodySmall)).lineLimit(2)
                    }
                    Label(watchStatus(watch),
                        systemImage: watch.enabled ? (watch.delivery == .push ? "bell" : "tray") : "pause.circle")
                        .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                JarvisIcon(.chevronRight).font(JarvisFont.font(.subheading))
                    .foregroundStyle(JarvisTextTone.secondary.style).accessibilityHidden(true)
            }
            .foregroundStyle(JarvisTextTone.primary.style)
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.vertical, .listRowVertical)
        }
    }

    private func watchStatus(_ watch: JarvisXWatch) -> String {
        let delivery = watch.enabled ? (watch.delivery == .push ? "Inbox + phone notification" : "Inbox only") : "Paused"
        guard ranked, let priority = watch.priority else { return delivery }
        return "\(priority.title) priority · \(delivery)"
    }

    private func interestPreview(_ watch: JarvisXWatch) -> String {
        watch.interest.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    @ViewBuilder private func usageDetails(_ watches: [JarvisXWatch]) -> some View {
        if let usage {
            Text(usage.month).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            ForEach(watches) { watch in
                let entry = usage.watches.first { $0.id == watch.id }
                let reads = entry?.postReads ?? 0
                let cost = (entry?.estimatedUsd ?? 0).formatted(.currency(code: "USD").precision(.fractionLength(2...5)))
                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    Text(watch.handle.map { "@\($0)" } ?? interestPreview(watch))
                        .font(JarvisFont.font(.bodySmall)).lineLimit(2)
                    Text(reads == 1 ? "1 post read · \(cost) estimated" : "\(reads) post reads · \(cost) estimated")
                        .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                }
            }
        }
        if usageFailed {
            Text(usage == nil ? "Monthly usage is unavailable." : "Couldn't refresh monthly usage.")
                .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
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
            let response = try await client.loadRankedXWatchSettings()
            let fresh = try response.xWatchlist().watches
            guard !Task.isCancelled else { return }
            watches = fresh
            ranked = response.ranksXWatches
            loadError = nil
            #if DEBUG && targetEnvironment(simulator)
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--ui-test-navigation"), arguments.contains("--screenshot-x-watch-editor") {
                selection = fresh.first
            }
            #endif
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
    let onRanked: (Bool) -> Void

    @State private var watches: [JarvisXWatch]
    @State private var ranked: Bool
    @State private var person: Bool
    @State private var handle: String
    @State private var draft: JarvisXWatch
    @State private var expandsInterest = false
    @State private var working = false
    @State private var confirmRemove = false
    @State private var mustRefresh = false
    @State private var readOnly = false
    @State private var errorMessage: String?

    init(client: JarvisSettingsClient, original: JarvisXWatch, watches: [JarvisXWatch], ranked: Bool,
         onRanked: @escaping (Bool) -> Void, onUpdate: @escaping ([JarvisXWatch]) -> Void) {
        self.client = client
        self.original = original
        _isNew = State(initialValue: !watches.contains { $0.id == original.id })
        self.onUpdate = onUpdate
        self.onRanked = onRanked
        _ranked = State(initialValue: ranked)
        _watches = State(initialValue: watches)
        _person = State(initialValue: original.handle != nil)
        _handle = State(initialValue: original.handle.map { "@" + $0 } ?? "")
        _draft = State(initialValue: original)
        #if DEBUG && targetEnvironment(simulator)
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--ui-test-navigation"), arguments.contains("--screenshot-x-interest-expanded") {
            _expandsInterest = State(initialValue: true)
        }
        #endif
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
                JarvisThemeVStack(alignment: .leading, spacing: .large) {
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
                    if ranked { priorityCard }
                    deliveryCard
                    if !isNew {
                        JarvisLabelledButton(title: "Remove entry", systemImage: "trash", isDisabled: mustRefresh,
                            isDestructive: true) { confirmRemove = true }
                        // On the button, so the choice opens by it (build 188).
                        .confirmationDialog(original.handle == nil ? "Remove this topic?" : "Remove this person?", isPresented: $confirmRemove, titleVisibility: .visible) {
                            Button("Remove", role: .destructive) { Task { await save(removing: true) } }
                            Button("Cancel", role: .cancel) {}
                        }
                    }
                }
                .jarvisPadding(.large)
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
        }
        .interactiveDismissDisabled(working)
        .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
    }

    private var matchCard: some View {
        JarvisInsightsCard {
            JarvisSegmentedBar(title: "Watch type", identifierPrefix: "proactive.xWatch.type",
                items: [.init(tag: true, title: "Person"), .init(tag: false, title: "Topic")], selection: $person)
            if person {
                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    Text("X handle").font(JarvisFont.font(.subheading))
                    TextField("X handle", text: $handle, prompt: Text("@handle"))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .leading)
                        .accessibilityIdentifier("proactive.xWatch.handle")
                    if !handle.isEmpty, JarvisXWatch.normalizedHandle(handle) == nil {
                        Text("Use 1–15 letters, numbers or underscores.").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                    }
                }
                Divider()
            }
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                JarvisThemeHStack(spacing: .small) {
                    Text("What matters").font(JarvisFont.font(.subheading)).accessibilityHidden(true)
                    Spacer(minLength: 0)
                    JarvisIconButton(title: expandsInterest ? "Collapse What matters" : "Expand What matters",
                        systemImage: expandsInterest ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
                        identifier: "proactive.xWatch.interest.expand") {
                        expandsInterest.toggle()
                    }
                }
                TextField("What matters", text: $draft.interest,
                    prompt: Text("e.g. Codex usage resets"), axis: .vertical)
                    .lineLimit((expandsInterest ? 20 : 10)...)
                    .jarvisPadding(.small)
                    .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.control)
                    .accessibilityIdentifier("proactive.xWatch.interest")
                if !draft.interest.isEmpty && JarvisXWatch.normalizedInterest(draft.interest) == nil {
                    Text("Describe the updates you want Jarvis to find.")
                        .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                }
            }
            if !person {
                Text("Specific topics limit how many posts X charges you to read.")
                    .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
    }

    private var priorityCard: some View {
        JarvisInsightsCard(title: "Priority") {
            JarvisSegmentedBar(title: "Priority", identifierPrefix: "proactive.xWatch.priority",
                items: JarvisSourcePriority.allCases.map { JarvisTabItem(tag: $0, title: $0.title) },
                selection: Binding(get: { draft.priority ?? .normal }, set: { draft.priority = $0 }))
            Text("Priority guides how much attention Jarvis gives a source. It does not change how updates are delivered.")
                .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
        }
    }

    private var deliveryCard: some View {
        JarvisInsightsCard(title: "Delivery") {
            deliveryRow("Inbox only", symbol: "tray", choice: .inbox)
            deliveryRow("Inbox + phone notification", symbol: "bell", choice: .push)
            Divider()
            Toggle("Follow updates", isOn: $draft.enabled).tint(JarvisPalette.shared.primaryColor)
                .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
        }
    }

    private func deliveryRow(_ title: String, symbol: String, choice: JarvisXWatch.Delivery) -> some View {
        JarvisRowButton(identifier: "proactive.xWatch.delivery.\(choice.rawValue)",
            action: { draft.delivery = choice }) {
            JarvisThemeHStack(spacing: .medium) {
                Label(title, systemImage: symbol)
                Spacer(minLength: 0)
                if draft.delivery == choice {
                    JarvisIcon(.checkmark).foregroundStyle(JarvisPalette.shared.primaryColor)
                        .accessibilityHidden(true)
                }
            }
            .foregroundStyle(JarvisTextTone.primary.style)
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
            let response = try await client.saveXWatches(next, expected: watches, ranked: ranked)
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
            let fresh = try await client.loadRankedXWatchSettings()
            watches = try fresh.xWatchlist().watches
            ranked = fresh.ranksXWatches
            onRanked(ranked)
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
