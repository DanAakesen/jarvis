import JarvisCore
import SwiftUI

/// Owns only an explicitly created test session. It never changes the normal Chat model.
@MainActor
private final class JarvisRuntimeTestModel: ObservableObject {
    @Published var availability: ChatRuntimeAvailability?
    @Published var selection: ChatRuntimeTest?
    @Published var session: ChatSession?
    @Published var messages: [JarvisChatRow] = []
    private(set) var latestHistoryRevision = 0
    @Published var sendRevision = 0
    @Published var composerDraft = ComposerDraft()
    @Published var partial = ""
    @Published var acknowledgment = ""
    @Published var progressUpdates: [String] = []
    @Published var turnStartedAt: Date?
    @Published var tools: [ChatToolActivity] = []
    @Published var isReconnecting = false
    @Published var phase: ChatProgress.Phase = .model
    @Published var loading = false
    @Published var creating = false
    @Published var sending = false
    @Published var stopping = false
    @Published var error: JarvisChatLocalizationKey?
    @Published private(set) var turnFeedback: String?
    @Published var recovery = ChatRuntimeRecovery()
    @Published var nextCursor: String?
    @Published var activeMessageID: String?
    private let client: JarvisChatClient?
    private let appLanguage: JarvisAppLanguage
    private var turn: Task<Void, Never>?

    init(client: JarvisChatClient?, appLanguage: JarvisAppLanguage) {
        self.client = client
        self.appLanguage = appLanguage
    }

    private func copy(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: appLanguage)
    }

    var canSend: Bool {
        session != nil && !loading && !sending && !recovery.requiresHistoryReview && !recovery.sessionBlocked &&
            !composerDraft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func checkAvailability() async {
        guard !loading else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            guard let client else { throw JarvisChatClientError.invalidResponse }
            let value = try await client.runtimeTestAvailability()
            try Task.checkCancellation()
            availability = value
            if let selection, availability?[selection].available != true { self.selection = nil }
        } catch {
            guard !Task.isCancelled else { return }
            availability = nil
            selection = nil
            self.error = .runtimeAvailabilityFailed
        }
    }

    func open() async {
        guard !loading, session == nil, let selection, availability?[selection].available == true else { return }
        loading = true
        creating = true
        error = nil
        do {
            guard let client else { throw JarvisChatClientError.invalidResponse }
            session = try await client.createSession(runtimeTest: selection)
        } catch { self.error = .runtimeCreateFailed }
        loading = false
        creating = false
        if session != nil { await refreshHistory() }
    }

    func refreshHistory(older: Bool = false) async {
        guard !loading, !sending, let client, let session else { return }
        loading = true
        defer { loading = false }
        error = nil
        do {
            let page = try await client.history(before: older ? nextCursor : nil, sessionId: session.id)
            try Task.checkCancellation()
            let incoming = page.messages.map(JarvisChatRow.init)
            if !older, incoming != messages { latestHistoryRevision += 1 }
            messages = older ? incoming + messages.filter { row in !incoming.contains { $0.id == row.id } } : incoming
            nextCursor = page.nextCursor
            guard !older else { return }
            if let activeMessageID {
                if page.confirmsTestReply(to: activeMessageID, sessionID: session.id) {
                    recordReplyReceived()
                    tools = []
                } else {
                    reconnect()
                }
            } else {
                recovery.historyReviewed()
            }
        } catch {
            guard !Task.isCancelled else { return }
            recovery.failed(code: nil)
            self.error = .runtimeHistoryFailed
        }
    }

    func send() {
        guard canSend, let client, let session else { return }
        sendRevision += 1
        let submittedText = composerDraft.consume()
        let draftRevision = composerDraft.revision
        sending = true
        error = nil
        turnFeedback = nil
        partial = ""
        activeMessageID = nil
        acknowledgment = ""
        tools = []
        isReconnecting = false
        phase = .model
        turnStartedAt = Date()
        progressUpdates = []
        turn = Task {
            defer {
                sending = false
                stopping = false
                isReconnecting = false
                turn = nil
            }
            do {
                let events = try await client.sendTurn(sessionId: session.id, text: submittedText.trimmingCharacters(in: .whitespacesAndNewlines))
                try await consume(events)
            } catch {
                if activeMessageID == nil { composerDraft.restore(submittedText, revision: draftRevision) }
                reportTurnEnding(error)
            }
        }
    }

    private func reconnect() {
        guard !sending, let client, let session, let activeMessageID else { return }
        sending = true
        isReconnecting = true
        turn = Task {
            defer { sending = false; stopping = false; isReconnecting = false; turn = nil }
            do {
                let events = try await client.reattachTurn(sessionId: session.id, messageId: activeMessageID)
                // The GET replays the same turn from the beginning; never POST it again.
                partial = ""
                acknowledgment = ""
                tools = []
                progressUpdates = []
                isReconnecting = false
                error = nil
                turnFeedback = nil
                try await consume(events)
            } catch {
                reportTurnEnding(error)
            }
        }
    }

    private func consume(_ events: AsyncThrowingStream<ChatEvent, any Error>) async throws {
        for try await event in events {
            switch event {
            case .user(let message):
                if turnStartedAt == nil { turnStartedAt = ChatWorkProgress.startDate(message.at) ?? Date() }
                activeMessageID = message.id
                append(JarvisChatRow(message))
            case .delta(let text): partial += text
            case .acknowledgment(let text):
                acknowledgment = text
                partial = ChatWorkProgress.removingUpdate(text, from: partial)
            case .commentary(let text):
                progressUpdates.append(text)
                partial = ChatWorkProgress.removingUpdate(text, from: partial)
            case .toolActivity(let tool):
                guard tool.messageId == activeMessageID else { continue }
                if let index = tools.firstIndex(where: { $0.id == tool.id }) {
                    if tools[index].outcome == nil || tool.outcome != nil { tools[index] = tool }
                } else { tools.append(tool) }
            case .progress(let progress): phase = progress.phase
            case .connectionState(let state): isReconnecting = state == .reconnecting
            case .done(let message):
                append(JarvisChatRow(message))
                recordReplyReceived()
                return
            case .continued(let message):
                append(JarvisChatRow(message))
                partial = ""
            case .interrupted(let message):
                var row = JarvisChatRow(message)
                row.interrupted = true
                append(row)
                partial = ""
            case .error(let failure): throw JarvisChatClientError.serverEvent(code: failure.code, message: failure.message)
            case .superseded, .foodInvitation, .unknown: break
            }
        }
        try Task.checkCancellation()
        throw JarvisChatClientError.streamEnded
    }

    private func recordReplyReceived() {
        partial = ""
        acknowledgment = ""
        progressUpdates = []
        activeMessageID = nil
        error = nil
        recovery.historyReviewed()
        turnFeedback = copy(.runtimeReplyReceived)
    }

    private func reportTurnEnding(_ failure: any Error) {
        let server = (failure as? JarvisChatClientError)?.serverFailure
        error = nil
        switch ChatTurnEnding.after(error: failure, taskCancelled: Task.isCancelled, accepted: activeMessageID != nil) {
        case .detached:
            break
        case .stopped:
            activeMessageID = nil
            recovery.historyReviewed()
            turnFeedback = server?.message ?? copy(.turnStopped)
        case .failed:
            activeMessageID = nil
            if let server { recovery.failed(code: server.code) }
            switch failure {
            case JarvisClientError.serviceUnavailable: turnFeedback = copy(.errUnavailable)
            case JarvisClientError.signInRequired: turnFeedback = copy(.errSignIn)
            case JarvisClientError.rateLimited: turnFeedback = copy(.errRateLimited)
            case JarvisClientError.networkFailure: turnFeedback = copy(.errOffline)
            case JarvisClientError.timedOut: turnFeedback = copy(.errTimedOut)
            case JarvisChatClientError.invalidTextLength: turnFeedback = copy(.errTextLength)
            default: turnFeedback = server?.message ?? copy(.errGeneric)
            }
        case .unconfirmed:
            recovery.failed(code: nil)
            turnFeedback = copy(.runtimeUncertain)
        }
    }

    func stop() async {
        guard !stopping, let client, let session, let activeMessageID else { return }
        stopping = true
        do {
            // Keep consuming the stream after cancellation so the final saved reply is visible.
            if try await client.cancelTurn(sessionId: session.id, messageId: activeMessageID) { return }
        } catch {
            // Losing the stop request does not fail the reply.
        }
        guard self.activeMessageID == activeMessageID else { return }
        stopping = false
        self.error = .turnStopUnconfirmed
    }

    private func append(_ message: JarvisChatRow) {
        latestHistoryRevision += 1
        messages.removeAll { $0.id == message.id }
        messages.append(message)
    }
}

struct JarvisRuntimeTestSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var model: JarvisRuntimeTestModel
    @State private var toolsExpanded = true
    @State private var selectedTimestampID: String?
    @State private var inputFocused = false
    @State private var requestTask: Task<Void, Never>?
    private let appLanguage: JarvisAppLanguage
    private let fixtureMode: Bool

    init(client: JarvisChatClient?, appLanguage: JarvisAppLanguage, fixtureMode: Bool = false) {
        _model = StateObject(wrappedValue: JarvisRuntimeTestModel(client: client, appLanguage: appLanguage))
        self.appLanguage = appLanguage
        self.fixtureMode = fixtureMode
    }

    private func copy(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: appLanguage)
    }

    private func label(_ runtime: ChatRuntimeTest) -> String {
        runtime == .copilot ? "Copilot" : copy(.runtimeCurrent)
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: JarvisDesignTokens.contentSpacing) {
                        if model.session?.runtimeTest != nil {
                            Text(copy(.runtimeHistoryNotice)).foregroundStyle(JarvisTextTone.secondary.style)
                            transcript
                        } else {
                            selector
                        }
                        if let feedback = model.turnFeedback {
                            Text(feedback).foregroundStyle(JarvisTextTone.primary.style)
                                .accessibilityIdentifier("runtimeTest.result")
                        }
                        if let error = model.error {
                            Text(copy(error)).foregroundStyle(JarvisTextTone.primary.style)
                                .accessibilityIdentifier("runtimeTest.error")
                        }
                        if model.recovery.sessionBlocked {
                            Text(copy(.runtimeBlocked)).foregroundStyle(JarvisTextTone.secondary.style)
                        }
                        if model.session != nil && (model.error != nil || model.recovery.requiresHistoryReview || model.recovery.sessionBlocked) {
                            JarvisLabelledButton(title: copy(.runtimeRefreshHistory), systemImage: "arrow.clockwise",
                                                 identifier: "runtimeTest.refresh", isDisabled: model.loading || model.sending) {
                                perform { await model.refreshHistory() }
                            }
                        }
                    }
                    .padding(JarvisDesignTokens.chatHorizontalInset)
                }
                .safeAreaInset(edge: .bottom) {
                    if model.session != nil { composer }
                }
                .modifier(JarvisChatFollowLatest(
                    proxy: proxy,
                    contentState: JarvisChatFollowContent(
                        historyRevision: model.latestHistoryRevision,
                        isSending: model.sending,
                        acknowledgment: model.acknowledgment,
                        progressUpdates: model.progressUpdates,
                        streamingText: model.partial,
                        tools: model.tools,
                        isReconnecting: model.isReconnecting,
                        errors: [model.error.map { copy($0) }, model.turnFeedback]
                    ),
                    sendRevision: model.sendRevision,
                    jumpToLatestTitle: copy(.jumpToLatest),
                    isEnabled: model.session != nil
                ))
            }
            .navigationTitle(model.session?.runtimeTest.map { "\(label($0)) · \(copy(.runtimeTitle))" } ?? copy(.runtimeTest))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    JarvisSheetCloseButton(title: copy(.runtimeReturn), isDisabled: model.sending || model.creating) { dismiss() }
                }
                .sharedBackgroundVisibility(.hidden)
            }
            .jarvisAmbientBackground(transparentNavigationBar: true)
        }
        .interactiveDismissDisabled(model.sending || model.creating)
        .task { await model.checkAvailability() }
        .onDisappear { requestTask?.cancel() }
    }

    private var selector: some View {
        VStack(alignment: .leading, spacing: JarvisDesignTokens.contentSpacing) {
            Text(copy(.runtimeTestIntro)).foregroundStyle(JarvisTextTone.secondary.style)
            if model.loading { JarvisLoadingView(title: copy(.runtimeChecking)) }
            ForEach(ChatRuntimeTest.allCases, id: \.rawValue) { runtime in
                let option = model.availability?[runtime]
                VStack(alignment: .leading, spacing: JarvisDesignTokens.compactSpacing) {
                    JarvisLabelledButton(title: label(runtime), systemImage: model.selection == runtime ? "checkmark.circle.fill" : "circle",
                                         identifier: "runtimeTest.\(runtime.rawValue)", isDisabled: model.loading || option?.available != true,
                                         isFullWidth: true, isLeading: true, isSelected: model.selection == runtime,
                                         usesSelectionFeedback: true) { model.selection = runtime }
                    if let option, !option.available {
                        Text(copy(reason(option.reason))).font(.footnote).foregroundStyle(JarvisTextTone.secondary.style)
                    }
                }
            }
            JarvisLabelledButton(title: copy(.runtimeOpen), systemImage: "bubble.left.and.bubble.right",
                                 identifier: "runtimeTest.open", isBusy: model.loading,
                                 isDisabled: model.selection == nil, isFullWidth: true, isEmphasised: true) {
                perform { await model.open() }
            }
            JarvisLabelledButton(title: copy(.runtimeRetry), systemImage: "arrow.clockwise",
                                 identifier: "runtimeTest.retry", isDisabled: model.loading) {
                perform { await model.checkAvailability() }
            }
        }
    }

    @ViewBuilder private var transcript: some View {
        if model.loading { JarvisLoadingView(title: copy(.runtimeRefreshHistory)) }
        if model.nextCursor != nil {
            JarvisLabelledButton(title: copy(.runtimeOlder), identifier: "runtimeTest.older", isDisabled: model.loading || model.sending) {
                perform { await model.refreshHistory(older: true) }
            }
        }
        if !model.loading && model.messages.isEmpty && !model.sending {
            Text(copy(.runtimeEmpty)).foregroundStyle(JarvisTextTone.secondary.style)
        }
        ForEach(model.messages) { message in
            VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageDetailSpacing) {
                Text(message.role == .dan ? copy(.runtimeYou) : "Jarvis").font(.headline)
                if selectedTimestampID == message.id, let date = ChatWorkProgress.startDate(message.at) {
                    Text(date, format: .dateTime.hour().minute())
                        .font(.caption2).foregroundStyle(JarvisTextTone.secondary.style)
                        .accessibilityIdentifier("runtimeTest.timestamp.\(message.id)")
                }
                JarvisSelectableReply(text: message.text, identifier: "runtimeTest.reply.\(message.id)",
                                      rendersMarkdown: message.role == .jarvis) {
                    selectedTimestampID = selectedTimestampID == message.id ? nil : message.id
                }
                .accessibilityAction(named: copy(.turnShowTime)) {
                    selectedTimestampID = selectedTimestampID == message.id ? nil : message.id
                }
                if message.interrupted {
                    Text(copy(.turnPartial)).font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("runtimeTest.message.\(message.id)")
        }
        if model.sending, let startedAt = model.turnStartedAt {
            JarvisChatWorkHeader(startedAt: startedAt, isReconnecting: model.isReconnecting,
                                language: appLanguage, identifier: "runtimeTest.elapsed")
        }
        if !model.acknowledgment.isEmpty {
            JarvisSelectableReply(text: model.acknowledgment, identifier: "runtimeTest.acknowledgment")
        }
        ForEach(Array(model.progressUpdates.enumerated()), id: \.offset) { index, text in
            JarvisSelectableReply(text: text, identifier: "runtimeTest.update.\(index)")
        }
        if !model.partial.isEmpty {
            JarvisSelectableReply(text: model.partial, identifier: "runtimeTest.reply.streaming")
            if !model.sending { Text(copy(.turnPartial)).font(.caption).foregroundStyle(JarvisTextTone.secondary.style) }
        }
        if model.sending || !model.tools.isEmpty {
            VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageDetailSpacing) {
                JarvisRowButton(identifier: model.sending ? "runtimeTest.progress" : "runtimeTest.tools",
                                action: { toolsExpanded.toggle() }) {
                    HStack(spacing: JarvisDesignTokens.chatMessageDetailSpacing) {
                        Text(copy(model.sending ? (model.isReconnecting ? .thinkingReconnecting :
                                (model.phase == .tools ? .turnWorking : .turnThinking)) : .toolActivity))
                        if !model.tools.isEmpty { Text("\(model.tools.count)") }
                        JarvisIcon(toolsExpanded ? .chevronDown : .chevronRight)
                            .accessibilityHidden(true)
                    }
                    .font(.footnote).foregroundStyle(JarvisTextTone.secondary.style)
                }
                if toolsExpanded {
                    JarvisChatToolActivityList(groups: ChatToolActivityGroup.grouping(model.tools),
                                              language: appLanguage, identifierPrefix: "runtimeTest")
                }
            }
            .onChange(of: model.sending, initial: true) { _, sending in toolsExpanded = sending }
        }
    }

    private var composer: some View {
        JarvisComposerBar(placeholder: copy(.runtimeMessage), draft: $model.composerDraft, isFocused: $inputFocused,
                          inputIdentifier: "runtimeTest.input", isInputDisabled: model.loading || model.sending || model.recovery.requiresHistoryReview || model.recovery.sessionBlocked,
                          rimState: model.sending ? .thinking : .idle, isRimAnimated: !fixtureMode && !reduceMotion,
                          onSubmit: model.send, header: { EmptyView() }, leading: { EmptyView() }, actions: {
            if model.sending {
                JarvisComposerIconButton(title: copy(.runtimeStop), systemImage: "stop.fill", identifier: "runtimeTest.stop",
                                         isDisabled: model.activeMessageID == nil || model.stopping) { Task { await model.stop() } }
            } else {
                JarvisComposerIconButton(title: copy(.sendMessage), systemImage: "arrow.up", identifier: "runtimeTest.send",
                                         isDisabled: !model.canSend, action: model.send)
            }
        })
    }

    private func perform(_ action: @escaping @MainActor () async -> Void) {
        requestTask?.cancel()
        requestTask = Task { await action() }
    }

    private func reason(_ code: String?) -> JarvisChatLocalizationKey {
        switch code {
        case "copilot_not_configured": .runtimeNotConfigured
        case "copilot_not_verified": .runtimeNotVerified
        case "copilot_policy_not_verified": .runtimePolicyNotVerified
        case "copilot_settings_mismatch": .runtimeSettingsMismatch
        case "copilot_definition_mismatch": .runtimeDefinitionMismatch
        case "verification_unavailable": .runtimeVerificationFailed
        case "storage_unavailable": .runtimeStorageUnavailable
        default: .runtimeUnavailable
        }
    }
}
