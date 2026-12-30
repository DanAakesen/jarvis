import JarvisCore
import SwiftUI

/// The session, the app's root: a big orb that starts live voice, the keyboard bottom left and the mic bottom right.
/// Dictation and writing only fill a draft, so nothing is sent by itself. Turning the crown reveals the conversation:
/// the Home briefing as one card swiped sideways, then the latest messages, with a small Jarvis mark that also starts
/// voice. While a call is live, or voice could not reach the iPhone, the voice screen takes its place.
struct WatchSessionView: View {
    @EnvironmentObject private var model: WatchModel
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isLuminanceReduced) private var isDimmed
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var pendingDictation: Bool
    /// Counts the returns to the orb (the idle return).
    var returnToTop = 0
    var openMenu: () -> Void

    @State private var loadingHistory = false
    @State private var sends = 0
    @State private var orbVisible = true
    @State private var endVisible = false
    @State private var composerHeight: CGFloat = CGFloat(WatchDesignMetrics.ringButton)
    @State private var safeAreaTop: CGFloat = 0
    @State private var contentWidth: CGFloat = 0
    /// The draft open in its editor.
    @State private var draftEdit: WatchDraftEdit?

    private var voiceScreen: Bool {
        model.startingVoice || model.voiceID != nil || model.audioFailure?.phoneLost == true
    }
    private var hasDraft: Bool { !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var canTalk: Bool { !model.busy && model.dictationState == .idle && !model.isSignedOut }
    private var composerDisabled: Bool { model.busy || model.dictationState != .idle || model.isSignedOut }

    /// Real content after the newest message, so scrolling to the end brings it fully above the composer.
    private var clearance: CGFloat {
        CGFloat(WatchChatLayout.endClearance(composerHeight: Double(composerHeight), stackSpacing: WatchDesignMetrics.gap))
    }
    private var bubbleMaxWidth: CGFloat {
        let width = contentWidth - 2 * CGFloat(WatchDesignMetrics.pagePadding)
        return width > 0 ? width * CGFloat(WatchDesignMetrics.bubbleMaxShare) : .infinity
    }
    /// The latest messages, and always back to a message a reply notification opened.
    private var shownMessages: [WatchModel.Message] {
        let all = model.messages
        var start = max(0, all.count - WatchDesignMetrics.sessionMessages)
        if let target = model.replyTargetMessageID, let index = all.firstIndex(where: { $0.id == target }) {
            start = min(start, index)
        }
        return Array(all[start...])
    }

    var body: some View {
        Group {
            if voiceScreen {
                WatchVoiceView()
            } else {
                ZStack(alignment: .bottom) {
                    conversation
                    composer
                }
                .overlay(alignment: .top) { topShield }
                .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top } action: { safeAreaTop = $0 }
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        WatchToolbarButton(icon: .squareGrid2x2, label: "Menu",
                                           identifier: "watch.session.menu", action: openMenu)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(WatchColor.ground)
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
        .sheet(item: $draftEdit) { edit in
            NavigationStack { WatchDraftEditor(edit: edit) }
        }
        // A call takes the screen; the editor closes and the draft stays as it was.
        .onChange(of: voiceScreen) { _, live in if live { draftEdit = nil } }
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

    /// Black behind Menu and the clock, so scrolled words are never read through them.
    private var topShield: some View {
        VStack(spacing: 0) {
            WatchColor.ground.frame(height: safeAreaTop)
            WatchEdgeFade(edge: .top).frame(height: CGFloat(WatchDesignMetrics.edgeFade))
        }
        .offset(y: -safeAreaTop)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func loadHistory() async {
        loadingHistory = true
        await model.history()
        loadingHistory = false
    }

    private func dictate() {
        Task { await model.startDictation() }
    }

    private func beginPendingDictation() {
        guard pendingDictation else { return }
        pendingDictation = false
        // The open editor has its own mic; a second dictation under it would change the draft being edited.
        guard draftEdit == nil else { return }
        Task { await Task.yield(); await model.startDictation() }
    }

    // MARK: Conversation

    private var conversation: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: CGFloat(WatchDesignMetrics.gap)) {
                    orbPage
                        .containerRelativeFrame(.vertical)
                        .onScrollVisibilityChange(threshold: 0.5) { orbVisible = $0 }
                        .id("orb")
                    notices
                    if !model.isSignedOut {
                        WatchBriefingCards().opacity(isDimmed ? 0 : 1)
                    }
                    ForEach(shownMessages) { message in row(message).opacity(isDimmed ? 0 : 1) }
                    if let failure = model.audioFailure {
                        audioRetry(failure)
                    }
                    Color.clear.frame(height: clearance)
                        .onScrollVisibilityChange(threshold: 0.2) { endVisible = $0 }
                        .id("latest")
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, CGFloat(WatchDesignMetrics.pagePadding))
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { contentWidth = $0 }
            .ignoresSafeArea(.container, edges: .bottom)
            .task(id: model.replyTargetMessageID) {
                guard let messageID = model.replyTargetMessageID else { return }
                await Task.yield()
                var transaction = Transaction(animation: nil)
                transaction.disablesAnimations = true
                withTransaction(transaction) { proxy.scrollTo(messageID, anchor: .center) }
            }
            .task { await captureReady(proxy) }
            .onChange(of: model.revealsConversation, initial: true) { _, reveals in
                guard reveals else { return }
                model.revealsConversation = false
                Task { await Task.yield(); proxy.scrollTo("latest", anchor: .bottom) }
            }
            .onChange(of: returnToTop) { _, _ in proxy.scrollTo("orb", anchor: .top) }
            .onChange(of: model.audioFailure) { _, failure in
                if failure != nil { proxy.scrollTo("latest", anchor: .bottom) }
            }
            .onChange(of: model.messages.last?.text) { _, _ in
                if endVisible { follow(proxy) }
            }
            .onChange(of: model.messages.last?.id) { _, _ in
                // Sending always goes to the conversation's end; incoming text never moves a reader.
                if model.messages.last?.user == true { follow(proxy) }
            }
        }
    }

    private func follow(_ proxy: ScrollViewProxy) {
        WatchMotion.animate(.fast, scale: theme.motion.scale, reduceMotion: reduceMotion) {
            proxy.scrollTo("latest", anchor: .bottom)
        }
    }

    @ViewBuilder
    private var orbPage: some View {
        VStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
            #if DEBUG
            if let forced = Self.forcedState {
                forced
            } else {
                liveOrbPage
            }
            #else
            liveOrbPage
            #endif
        }
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private var liveOrbPage: some View {
        if model.isSignedOut {
            WatchStateView.signedOut(retry: { Task { await loadHistory() } })
        } else {
            Button { Task { await model.startVoice() } } label: {
                WatchFilamentOrb(activity: .calm, size: WatchDesignMetrics.sessionOrb, isStill: isDimmed)
                    .opacity(isDimmed ? WatchDesignMetrics.disabledOpacity : 1)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(!canTalk)
            .handGestureShortcut(.primaryAction, isEnabled: orbVisible && canTalk && !hasDraft)
            .accessibilityLabel("Talk to Jarvis")
            .accessibilityIdentifier("watch.session.orb")
            if !connection.reachable && !connection.connecting {
                Text("iPhone not reachable").watchType(.small).foregroundStyle(WatchColor.inkMuted)
            }
        }
    }

    @ViewBuilder
    private var notices: some View {
        if let error = model.historyError, !model.isSignedOut, connection.reachable {
            notice(error).accessibilityIdentifier("watch.history.error")
        } else if loadingHistory && model.messages.isEmpty {
            notice("Loading the conversation")
        }
    }

    private func notice(_ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CGFloat(WatchDesignMetrics.gap)) {
            WatchStatusMark(kind: .caution)
            Text(text).watchType(.small).foregroundStyle(WatchColor.inkMuted)
        }
        .accessibilityElement(children: .combine)
    }

    private func audioRetry(_ failure: WatchModel.AudioFailure) -> some View {
        VStack(alignment: .leading, spacing: CGFloat(WatchDesignMetrics.gap)) {
            Text(failure.message).watchType(.caption).foregroundStyle(WatchColor.ink)
                .fixedSize(horizontal: false, vertical: true)
            WatchPill(title: "Retry", icon: .arrowClockwise, isSmall: true, expands: false,
                      isEnabled: !composerDisabled, identifier: "watch.session.retryAudio") {
                Task { await model.retryAudio() }
            }
            .accessibilityHint(failure.action == .dictation ? "Try dictation again" : "Start voice again")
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
                if model.isUnsent(message.id) {
                    WatchNotSentMark { Task { await model.retryUnsent(message.id) } }
                }
            } else {
                Text(message.text)
                    .watchType(.reply)
                    .foregroundStyle(WatchColor.ink)
                    .accessibilityLabel("Jarvis: \(message.text)")
            }
        }
        .frame(maxWidth: .infinity, alignment: message.user ? .trailing : .leading)
        .privacySensitive()
        .id(message.id)
    }

    private var bubbleShape: UnevenRoundedRectangle {
        let radius = CGFloat(WatchDesignMetrics.bubbleRadius)
        return UnevenRoundedRectangle(cornerRadii: .init(topLeading: radius, bottomLeading: radius,
                                                         bottomTrailing: CGFloat(WatchDesignMetrics.bubbleCornerTail),
                                                         topTrailing: radius))
    }

    private var draftShape: RoundedRectangle {
        RoundedRectangle(cornerRadius: CGFloat(WatchDesignMetrics.rowRadius))
    }

    // MARK: Composer

    /// Keyboard, mark and mic; or the draft with Send; or the dictation with Stop.
    private var composer: some View {
        let enclosed = model.dictationState != .idle || (hasDraft && model.busy)
        return HStack(alignment: .bottom, spacing: CGFloat(WatchDesignMetrics.gap)) {
            if model.dictationState != .idle {
                dictationContent
            } else if hasDraft {
                draftContent
            } else {
                idleContent
            }
        }
        .padding(CGFloat(WatchDesignMetrics.rowPaddingVertical))
        .frame(maxWidth: .infinity)
        .background {
            if enclosed { Capsule().fill(WatchColor.surfaceRaised) }
        }
        .overlay {
            if enclosed { WatchComposerLights(isWorking: model.busy, isAnimated: lightsAnimated) }
        }
        .padding(.horizontal, CGFloat(WatchDesignMetrics.pagePadding))
        .padding(.bottom, CGFloat(WatchDesignMetrics.composerBottom - WatchDesignMetrics.rowPaddingVertical))
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerHeight = $0 }
        .background(alignment: .bottom) {
            if !orbVisible {
                WatchEdgeFade(edge: .bottom).frame(height: composerHeight + CGFloat(WatchDesignMetrics.edgeFade))
            }
        }
        // Anchored to the screen's bottom edge, not to the safe area above it, as the approved view draws it.
        .frame(maxHeight: .infinity, alignment: .bottom)
        .ignoresSafeArea(.container, edges: .bottom)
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
        WatchWriteLink(isEnabled: !composerDisabled, identifier: "watch.session.write",
                       write: { model.draft = $0 }) {
            WatchRoundLabel(icon: .keyboard, size: WatchDesignMetrics.ringButton)
        }
        Spacer(minLength: 0)
        if !orbVisible {
            mark
            Spacer(minLength: 0)
        }
        WatchRoundButton(icon: .micFill, label: "Dictate", size: WatchDesignMetrics.ringButton,
                         isEnabled: !composerDisabled, identifier: "watch.session.dictate", action: dictate)
    }

    private var mark: some View {
        Button { Task { await model.startVoice() } } label: {
            Image("JarvisMark")
                .resizable()
                .scaledToFit()
                .frame(width: WatchDesignMetrics.markImage, height: WatchDesignMetrics.markImage)
                .frame(width: WatchDesignMetrics.markButton, height: WatchDesignMetrics.markButton)
                .background(WatchColor.fillControl, in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(!canTalk)
        .handGestureShortcut(.primaryAction, isEnabled: canTalk)
        .accessibilityLabel("Talk to Jarvis")
        .accessibilityIdentifier("watch.session.mark")
        // The bigger mark sits a little lower than the buttons beside it.
        .padding(.bottom, CGFloat(WatchDesignMetrics.markBottom - WatchDesignMetrics.composerBottom))
    }

    @ViewBuilder
    private var draftContent: some View {
        // A solid button, so chat text behind never shows through. It opens the words in their own editor, where Done
        // only saves them and Delete drops them; only Send sends.
        Button { draftEdit = model.editDraft() } label: {
            Text(model.draft)
                .watchType(.body)
                .foregroundStyle(composerDisabled ? WatchColor.inkMuted : WatchColor.ink)
                .lineLimit(3)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, CGFloat(WatchDesignMetrics.rowPaddingHorizontal))
                .padding(.vertical, CGFloat(WatchDesignMetrics.gap))
                .frame(maxWidth: .infinity, minHeight: CGFloat(WatchDesignMetrics.ringButton), alignment: .leading)
                .background(WatchColor.surfaceRaised, in: draftShape)
                .contentShape(draftShape)
                .privacySensitive()
        }
        .buttonStyle(.plain)
        .disabled(composerDisabled)
        .accessibilityLabel("Edit message")
        .accessibilityValue(model.draft)
        .accessibilityHint("Opens the draft to edit or delete")
        .accessibilityIdentifier("watch.session.editDraft")
        WatchRingButton(icon: .arrowUp, label: "Send message", isEnabled: !composerDisabled,
                        identifier: "watch.session.send") {
            sends += 1
            Task { await model.send() }
        }
        .watchSendPulse(sends)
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

    private func captureReady(_ proxy: ScrollViewProxy) async {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("--watch-fixture") else { return }
        if arguments.contains("--watch-screen=chat") {
            try? await Task.sleep(for: .milliseconds(600))
            proxy.scrollTo("latest", anchor: .bottom)
        }
        WatchPreview.captureReady(arguments.contains("--watch-screen=chat") ? "chat" : "session")
        #endif
    }

    #if DEBUG
    /// Simulator captures of the states that need no connection: `--watch-chat-state=offline|signedout`.
    private static var forcedState: WatchStateView? {
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("--watch-fixture"),
              let state = arguments.first(where: { $0.hasPrefix("--watch-chat-state=") }) else { return nil }
        switch String(state.dropFirst("--watch-chat-state=".count)) {
        case "offline": return WatchStateView.offline(retry: {}, dictate: {})
        case "signedout": return WatchStateView.signedOut(retry: {})
        default: return nil
        }
    }
    #endif
}
