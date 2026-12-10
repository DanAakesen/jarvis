import JarvisCore
import SwiftUI

/// Chat: your words in right-aligned bubbles, Jarvis's replies as plain text, and a capsule at the bottom with the
/// Dictate pill and the Talk and Write rings. The composer has no caret mode on the Watch: its lights are still while
/// it waits and sweep while a reply is on its way.
struct WatchChatView: View {
    @EnvironmentObject private var model: WatchModel
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    /// The reader reopened the composer while browsing history; any new scroll away from the end clears it.
    @State private var reopened = false
    @State private var reading = false
    @State private var loadingHistory = false
    @State private var sends = 0
    @FocusState private var editingDraft: Bool
    @AccessibilityFocusState private var messageFocused: Bool
    @State private var composerHeight: CGFloat = 52
    @State private var safeAreaBottom: CGFloat = 0
    @State private var contentWidth: CGFloat = 0
    var dictate: () -> Void
    @Binding var pendingDictation: Bool

    /// Real content after the newest message, so scrolling to the end brings it fully above the composer.
    private var clearance: CGFloat {
        CGFloat(WatchChatLayout.endClearance(composerHeight: Double(composerHeight), safeAreaBottom: Double(safeAreaBottom)))
    }

    /// Drafting, dictation and voice keep their controls on screen; only an idle composer may shrink.
    private var composerBusy: Bool {
        editingDraft || !model.draft.isEmpty || model.startingVoice || model.dictationState != .idle
    }
    private var expanded: Bool { !reading || reopened || composerBusy }
    private var composerDisabled: Bool {
        model.busy || model.startingVoice || model.voiceID != nil || model.dictationState != .idle
    }
    private var hasDraft: Bool { !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var bubbleMaxWidth: CGFloat {
        let width = contentWidth - 2 * CGFloat(WatchDesignMetrics.pagePadding)
        return width > 0 ? width * CGFloat(WatchDesignMetrics.bubbleMaxShare) : .infinity
    }

    var body: some View {
        Group {
            if model.voiceID != nil {
                WatchVoiceView()
            } else {
                ZStack(alignment: .bottom) {
                    conversation
                    composerLayer
                }
                .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: { safeAreaBottom = $0 }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(WatchColor.ground)
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
        .task {
            beginPendingDictation()
            await loadHistory()
        }
        .onChange(of: pendingDictation) { _, pending in if pending { beginPendingDictation() } }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await loadHistory() } }
            else if phase == .background { model.interruptDictation() }
        }
        .onDisappear {
            model.interruptDictation()
            model.leaveReplyDeepLink()
        }
        .onChange(of: connection.reachable) { _, reachable in if reachable && !model.busy { Task { await loadHistory() } } }
    }

    private func loadHistory() async {
        loadingHistory = true
        await model.history()
        loadingHistory = false
    }

    // MARK: Conversation

    /// One continuous scroll view; the system navigation bar and the floating composer sit above it.
    private var conversation: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: CGFloat(WatchDesignMetrics.gap)) {
                    if model.messages.isEmpty {
                        emptyState
                    } else {
                        notices
                    }
                    ForEach(model.messages) { message in row(message) }
                    if let failure = model.audioFailure {
                        Text(failure.message).watchType(.caption).foregroundStyle(WatchColor.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        WatchPill(title: "Retry", icon: .arrowClockwise, isSmall: true, expands: false,
                                  isEnabled: !composerDisabled, identifier: "watch.chat.retryAudio") {
                            Task { await model.retryAudio() }
                        }
                        .accessibilityHint(failure.action == .dictation ? "Try dictation again" : "Start voice again")
                    }
                    Color.clear.frame(height: clearance).id("latest").accessibilityHidden(true)
                }
                .padding(.horizontal, CGFloat(WatchDesignMetrics.pagePadding))
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { contentWidth = $0 }
            .defaultScrollAnchor(.bottom)
            .task(id: model.replyTargetMessageID) {
                guard let messageID = model.replyTargetMessageID else { return }
                await Task.yield()
                var transaction = Transaction(animation: nil)
                transaction.disablesAnimations = true
                withTransaction(transaction) {
                    proxy.scrollTo(messageID, anchor: .center)
                }
            }
            .task {
                #if DEBUG
                // Simulator capture of the reading-history state from synthetic messages.
                if ProcessInfo.processInfo.arguments.contains("--watch-chat-reading"), model.messages.count > 1 {
                    try? await Task.sleep(for: .milliseconds(600))
                    proxy.scrollTo(model.messages[1].id, anchor: .top)
                }
                #endif
            }
            // The clearance is real content, not a margin: scrolling anchors ignore margins, which left the last lines behind the composer.
            .ignoresSafeArea(.container, edges: .bottom)
            .onScrollGeometryChange(for: CGFloat.self) { geometry in
                max(0, geometry.contentSize.height - geometry.visibleRect.maxY)
            } action: { _, distance in
                let next = WatchChatLayout.isReading(distanceFromEnd: Double(distance), wasReading: reading, clearance: Double(clearance))
                guard next != reading else { return }
                WatchMotion.animate(.base, scale: theme.motion.scale, reduceMotion: reduceMotion) {
                    reading = next
                    if !next { reopened = false }
                }
            }
            .onScrollPhaseChange { _, phase in
                // A new scroll while reading history collapses a composer the reader had reopened.
                if phase.isScrolling, reading, reopened {
                    WatchMotion.animate(.base, scale: theme.motion.scale, reduceMotion: reduceMotion) { reopened = false }
                }
            }
            .onChange(of: clearance) { _, _ in
                // A taller composer (status row) must not slide the newest message back under it.
                guard !reading else { return }
                proxy.scrollTo("latest", anchor: .bottom)
            }
            .onChange(of: model.audioFailure) { _, failure in
                guard failure != nil else { return }
                reopened = true
                proxy.scrollTo("latest", anchor: .bottom)
            }
            .onChange(of: model.messages.last?.text) { _, _ in
                guard !reading else { return }
                WatchMotion.animate(.fast, scale: theme.motion.scale, reduceMotion: reduceMotion) {
                    proxy.scrollTo("latest", anchor: .bottom)
                }
            }
            .onChange(of: model.messages.last?.id) { _, _ in
                // Sending always returns to the conversation's end; incoming text never moves a reader.
                guard model.messages.last?.user == true else { return }
                reopened = true
                WatchMotion.animate(.fast, scale: theme.motion.scale, reduceMotion: reduceMotion) {
                    proxy.scrollTo("latest", anchor: .bottom)
                }
            }
        }
    }

    @ViewBuilder
    private func row(_ message: WatchModel.Message) -> some View {
        VStack(alignment: message.user ? .trailing : .leading, spacing: 4) {
            if message.user {
                Text(message.text)
                    .watchType(.bubble)
                    .foregroundStyle(WatchColor.ink)
                    .padding(.horizontal, CGFloat(WatchDesignMetrics.rowPaddingHorizontal))
                    .padding(.vertical, CGFloat(WatchDesignMetrics.gap))
                    .background(WatchColor.accentSoft, in: bubbleShape)
                    .frame(maxWidth: bubbleMaxWidth, alignment: .trailing)
                    .accessibilityLabel("You: \(message.text)")
                if message.id == model.unsentMessageID {
                    WatchNotSentMark { Task { await model.retryUnsent() } }
                }
            } else {
                Text(message.text)
                    .watchType(.reply)
                    .foregroundStyle(WatchColor.ink)
                    .accessibilityLabel("Jarvis: \(message.text)")
            }
        }
        .frame(maxWidth: .infinity, alignment: message.user ? .trailing : .leading)
        .id(message.id)
    }

    private var bubbleShape: UnevenRoundedRectangle {
        let radius = CGFloat(WatchDesignMetrics.bubbleRadius)
        return UnevenRoundedRectangle(cornerRadii: .init(topLeading: radius, bottomLeading: radius,
                                                         bottomTrailing: CGFloat(WatchDesignMetrics.bubbleCornerTail),
                                                         topTrailing: radius))
    }

    // MARK: States

    /// Shown instead of the conversation while there is none to show.
    @ViewBuilder
    private var emptyState: some View {
        #if DEBUG
        if let forced = Self.forcedState {
            forced
        } else {
            liveEmptyState
        }
        #else
        liveEmptyState
        #endif
    }

    @ViewBuilder
    private var liveEmptyState: some View {
        if !connection.reachable {
            if connection.connecting {
                WatchStateView.loading("Connecting to iPhone")
            } else {
                WatchStateView.offline(retry: { Task { await loadHistory() } }, dictate: dictate)
            }
        } else if let error = model.historyError {
            if error == WatchFailure.signInRequired.message {
                WatchStateView.signedOut(retry: { Task { await loadHistory() } })
            } else {
                WatchStateView.failed(error, retry: { Task { await loadHistory() } })
            }
        } else if loadingHistory {
            WatchStateView.loading("Loading chat")
        } else {
            WatchStateView.empty("No messages yet", message: "Talk, dictate or write to start.", icon: .textBubble)
        }
    }

    /// Above a conversation that is already on screen: the iPhone is away, or the history could not refresh.
    @ViewBuilder
    private var notices: some View {
        if !connection.reachable {
            notice("iPhone not reachable. Talk and sending need a connection.")
        } else if let error = model.historyError {
            notice(error).accessibilityIdentifier("watch.history.error")
        }
    }

    private func notice(_ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CGFloat(WatchDesignMetrics.gap)) {
            WatchStatusMark(kind: .caution)
            Text(text).watchType(.small).foregroundStyle(WatchColor.inkMuted)
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: Composer

    private func reopenComposer() {
        WatchMotion.animate(.base, scale: theme.motion.scale, reduceMotion: reduceMotion) { reopened = true }
        Task { await Task.yield(); messageFocused = true }
    }

    private func beginPendingDictation() {
        guard pendingDictation else { return }
        pendingDictation = false
        Task { await Task.yield(); dictate() }
    }

    private var composerLayer: some View {
        VStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
            if expanded {
                VStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                    if model.startingVoice { voiceStartStatus }
                    bar
                }
                .padding(.horizontal, CGFloat(WatchDesignMetrics.pagePadding))
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerHeight = $0 }
                .background(alignment: .bottom) { WatchEdgeFade(edge: .bottom).frame(height: composerHeight + 24).offset(y: 8) }
                .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.9, anchor: .bottomTrailing)))
            } else {
                HStack {
                    Spacer(minLength: 0)
                    WatchRingButton(icon: .ellipsisBubble, label: "Reply", identifier: "watch.chat.reply",
                                    action: reopenComposer)
                }
                .padding(.horizontal, CGFloat(WatchDesignMetrics.pagePadding))
                .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.8, anchor: .bottomTrailing)))
            }
        }
    }

    /// The capsule: Dictate with the Talk and Write rings, or the draft with Send, or the dictation with Stop.
    private var bar: some View {
        HStack(alignment: .bottom, spacing: CGFloat(WatchDesignMetrics.gap)) {
            switch model.dictationState {
            case .idle:
                if hasDraft { draftContent } else { idleContent }
            case .listening, .connecting, .finishing:
                dictationContent
            }
        }
        .padding(CGFloat(WatchDesignMetrics.rowPaddingVertical))
        .frame(maxWidth: .infinity)
        .background(WatchColor.surfaceRaised, in: Capsule())
        .overlay { WatchComposerLights(isWorking: model.busy, isAnimated: lightsAnimated) }
    }

    private var lightsAnimated: Bool {
        #if DEBUG
        return !ProcessInfo.processInfo.arguments.contains("--watch-fixture")
        #else
        return true
        #endif
    }

    @ViewBuilder
    private var idleContent: some View {
        WatchPill(title: "Dictate", kind: .go, isEnabled: !composerDisabled,
                  identifier: "watch.chat.dictate", action: dictate)
        WatchRingButton(icon: .waveform, label: "Start voice", isEnabled: !composerDisabled,
                        identifier: "watch.chat.talk") { Task { await model.startVoice() } }
        trailingSlot
    }

    @ViewBuilder
    private var draftContent: some View {
        // The text sizes the capsule. The native field over it handles the tap and opens the keyboard.
        Text(verbatim: model.draft)
            .watchType(.body)
            .foregroundStyle(WatchColor.ink)
            .lineLimit(3)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.leading, CGFloat(WatchDesignMetrics.rowPaddingHorizontal))
            .padding(.vertical, CGFloat(WatchDesignMetrics.gap))
            .frame(maxWidth: .infinity, minHeight: CGFloat(WatchDesignMetrics.ringButton), alignment: .leading)
            .accessibilityHidden(true)
            .overlay { draftField.frame(maxWidth: .infinity, maxHeight: .infinity) }
        trailingSlot
    }

    /// Write when the draft is empty, Send when it is not. One 40 pt slot, so the send pulse grows from the same place.
    private var trailingSlot: some View {
        ZStack {
            if hasDraft {
                WatchRingButton(icon: .arrowUp, label: "Send message", isEnabled: !composerDisabled,
                                identifier: "watch.chat.send") {
                    sends += 1
                    Task { await model.send() }
                }
            } else {
                ZStack {
                    WatchRingLabel(icon: .pencil)
                    draftField.frame(width: CGFloat(WatchDesignMetrics.ringButton),
                                     height: CGFloat(WatchDesignMetrics.ringButton))
                }
                .opacity(composerDisabled ? WatchDesignMetrics.disabledOpacity : 1)
            }
        }
        .frame(width: CGFloat(WatchDesignMetrics.ringButton), height: CGFloat(WatchDesignMetrics.ringButton))
        .watchSendPulse(sends)
    }

    private var draftField: some View {
        TextField("Message", text: $model.draft, axis: .vertical)
            .textFieldStyle(.plain)
            .focused($editingDraft)
            .mask { Color.clear }
            .contentShape(Rectangle())
            .disabled(composerDisabled)
            .accessibilityLabel(hasDraft ? "Edit message" : "Write")
            .accessibilityFocused($messageFocused)
            .accessibilityIdentifier("watch.chat.editDraft")
    }

    @ViewBuilder
    private var dictationContent: some View {
        Text(dictationText)
            .watchType(.state)
            .foregroundStyle(WatchColor.ink)
            .lineLimit(2)
            .padding(.leading, CGFloat(WatchDesignMetrics.rowPaddingHorizontal))
            .frame(maxWidth: .infinity, minHeight: CGFloat(WatchDesignMetrics.ringButton), alignment: .leading)
        if model.dictationState == .listening {
            WatchRingButton(icon: .stopFill, label: "Stop", tone: .critical, identifier: "watch.dictation.stop") {
                Task { await model.stopDictation() }
            }
            .accessibilityHint("Finish dictation and add the words to your draft")
        } else {
            WatchRingButton(icon: .xmark, label: "Cancel dictation", tone: .critical,
                            identifier: "watch.dictation.cancel") { model.cancelDictation() }
        }
    }

    private var dictationText: String {
        switch model.dictationState {
        case .listening: model.repairingAudio ? "Audio changed. Reconnecting…" : "Listening…"
        case .connecting: "Preparing microphone…"
        case .finishing: "Transcribing…"
        case .idle: ""
        }
    }

    private var voiceStartStatus: some View {
        HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
            Text(model.waitingForVoiceConnection ? "Connecting to iPhone…" : "Starting voice…")
                .watchType(.small).foregroundStyle(WatchColor.inkMuted)
            Spacer(minLength: 0)
            WatchPill(title: "Cancel", isSmall: true, expands: false, identifier: "watch.chat.cancelVoice") {
                Task { await model.cancelVoiceStart() }
            }
            .accessibilityLabel("Cancel voice start")
        }
    }

    #if DEBUG
    /// Simulator captures of the states that need no connection: `--watch-chat-state=loading|offline|signedout`.
    private static var forcedState: WatchStateView? {
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("--watch-fixture"),
              let state = arguments.first(where: { $0.hasPrefix("--watch-chat-state=") }) else { return nil }
        switch String(state.dropFirst("--watch-chat-state=".count)) {
        case "loading": return WatchStateView.loading("Loading chat")
        case "offline": return WatchStateView.offline(retry: {}, dictate: {})
        case "signedout": return WatchStateView.signedOut(retry: {})
        default: return nil
        }
    }
    #endif
}
