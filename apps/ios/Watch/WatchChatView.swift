import JarvisCore
import SwiftUI

struct WatchChatView: View {
    @EnvironmentObject private var model: WatchModel
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    /// The reader reopened the composer while browsing history; any new scroll away from the end clears it.
    @State private var reopened = false
    @State private var reading = false
    @FocusState private var editingDraft: Bool
    @AccessibilityFocusState private var messageFocused: Bool
    @State private var composerHeight: CGFloat = 52
    @State private var safeAreaBottom: CGFloat = 0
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
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
        .task {
            beginPendingDictation()
            await model.history()
        }
        .onChange(of: pendingDictation) { _, pending in if pending { beginPendingDictation() } }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await model.history() } }
            else if phase == .background { model.interruptDictation() }
        }
        .onDisappear {
            model.interruptDictation()
            model.leaveReplyDeepLink()
        }
        .onChange(of: connection.reachable) { _, reachable in if reachable && !model.busy { Task { await model.history() } } }
    }

    /// One continuous scroll view; the system navigation bar and the floating composer sit above it.
    private var conversation: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    if !connection.reachable {
                        Text("iPhone unavailable. Voice and sending need a connection.").font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                    } else if let error = model.historyError {
                        Text(error).font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                            .accessibilityIdentifier("watch.history.error")
                    }
                    ForEach(model.messages) { message in
                        HStack {
                            if message.user { Spacer(minLength: 12) }
                            Text(message.text).font(.body)
                                .jarvisThemePadding(message.user ? 7 : 0)
                                .background {
                                    if message.user {
                                        JarvisThemeRoundedRectangle(cornerRadius: 15).fill(JarvisPalette.shared.primaryDarkColor.opacity(0.12))
                                            .overlay { JarvisThemeRoundedRectangle(cornerRadius: 15).stroke(JarvisPalette.shared.primaryDarkColor.opacity(0.34), lineWidth: 0.5) }
                                    }
                                }
                                .accessibilityLabel("\(message.user ? "You" : "Jarvis"): \(message.text)")
                            if !message.user { Spacer(minLength: 0) }
                        }.id(message.id)
                    }
                    if let failure = model.audioFailure {
                        Text(failure.message).font(.caption).fixedSize(horizontal: false, vertical: true)
                        WatchLabelledButton(title: "Retry", systemName: "arrow.clockwise") {
                            Task { await model.retryAudio() }
                        }
                        .disabled(composerDisabled)
                        .accessibilityHint(failure.action == .dictation ? "Try dictation again" : "Start voice again")
                    }
                    Color.clear.frame(height: clearance).id("latest").accessibilityHidden(true)
                }
            }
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
                JarvisMotion.animate(.snappy(duration: 0.22), profileScale: theme.motion.scale,
                                     reduceMotion: reduceMotion) {
                    reading = next
                    if !next { reopened = false }
                }
            }
            .onScrollPhaseChange { _, phase in
                // A new scroll while reading history collapses a composer the reader had reopened.
                if phase.isScrolling, reading, reopened {
                    JarvisMotion.animate(.snappy(duration: 0.22), profileScale: theme.motion.scale,
                                         reduceMotion: reduceMotion) { reopened = false }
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
                JarvisMotion.animate(.easeOut(duration: 0.15), profileScale: theme.motion.scale,
                                     reduceMotion: reduceMotion) { proxy.scrollTo("latest", anchor: .bottom) }
            }
            .onChange(of: model.messages.last?.id) { _, _ in
                // Sending always returns to the conversation's end; incoming text never moves a reader.
                guard model.messages.last?.user == true else { return }
                reopened = true
                JarvisMotion.animate(.easeOut(duration: 0.15), profileScale: theme.motion.scale,
                                     reduceMotion: reduceMotion) { proxy.scrollTo("latest", anchor: .bottom) }
            }
        }
    }

    private func reopenComposer() {
        JarvisMotion.animate(.snappy(duration: 0.22), profileScale: theme.motion.scale,
                             reduceMotion: reduceMotion) { reopened = true }
        Task { await Task.yield(); messageFocused = true }
    }

    private func beginPendingDictation() {
        guard pendingDictation else { return }
        pendingDictation = false
        Task { await Task.yield(); dictate() }
    }

    private var composerLayer: some View {
        VStack(spacing: 0) {
            if expanded {
                Group {
                    if model.dictationState == .idle {
                        composer
                    } else {
                        dictationControls
                    }
                }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerHeight = $0 }
                    .background(alignment: .bottom) { WatchEdgeFade(edge: .bottom).jarvisThemeFrame(height: composerHeight + 24).offset(y: 8) }
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.9, anchor: .bottomTrailing)))
            } else {
                HStack {
                    Spacer(minLength: 0)
                    WatchIconButton(systemName: "ellipsis.bubble", label: "Reply", action: reopenComposer)
                }.jarvisPadding(.horizontal, .compact)
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.8, anchor: .bottomTrailing)))
            }
        }
    }

    private var composer: some View {
        let hasDraft = !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return JarvisThemeVStack(spacing: .xSmall) {
            if model.startingVoice {
                voiceStartStatus
                    .jarvisThemePadding(.horizontal, points: 10).jarvisPadding(.vertical, .xSmall)
                    .watchGlass(in: JarvisThemeRoundedRectangle(cornerRadius: 18, style: .continuous))
                    .jarvisPadding(.horizontal, .xSmall)
            }
            HStack(alignment: .bottom, spacing: 0) {
                // The preview sizes the glass row. The native field still handles the tap and opens the keyboard.
                Text(verbatim: model.draft.isEmpty ? "Message" : model.draft)
                    .font(.callout)
                    .foregroundStyle(model.draft.isEmpty ? Color.secondary : Color.primary)
                    .lineLimit(model.draft.isEmpty ? 1 : 3)
                    .minimumScaleFactor(model.draft.isEmpty ? 0.8 : 1)
                    .fixedSize(horizontal: false, vertical: true)
                    .jarvisPadding(.vertical, .xSmall)
                    .jarvisThemeFrame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .accessibilityHidden(true)
                    .overlay {
                        TextField("Message", text: $model.draft, axis: .vertical)
                            .textFieldStyle(.plain)
                            .focused($editingDraft)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .mask { Color.clear }
                            .contentShape(Rectangle())
                            .disabled(composerDisabled)
                            .accessibilityLabel("Edit message")
                            .accessibilityFocused($messageFocused)
                            .accessibilityIdentifier("watch.chat.editDraft")
                    }
                if hasDraft {
                    Button { Task { await model.send() } } label: {
                        JarvisIcon(.arrowUpCircleFill)
                            .jarvisThemeFrame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .foregroundStyle(JarvisPalette.shared.primaryDarkColor)
                    .disabled(composerDisabled)
                    .accessibilityLabel("Send message")
                } else {
                    Button(action: dictate) {
                        JarvisIcon(.micFill)
                            .jarvisThemeFrame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .foregroundStyle(JarvisPalette.shared.primaryDarkColor)
                    .disabled(composerDisabled).accessibilityLabel("Dictate")
                    Button { Task { await model.startVoice() } } label: {
                        WatchOrb().jarvisThemeFrame(width: 26, height: 26)
                            .jarvisThemeFrame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .disabled(composerDisabled).accessibilityLabel("Start voice")
                }
            }.buttonStyle(.plain).jarvisPadding(.leading, .compact)
                .watchGlass(in: JarvisThemeRoundedRectangle(cornerRadius: 22, style: .continuous))
                .jarvisPadding(.horizontal, .xSmall)
        }
    }

    private var voiceStartStatus: some View {
        HStack {
            Text(model.waitingForVoiceConnection ? "Connecting to iPhone…" : "Starting voice…")
                .foregroundStyle(JarvisTextTone.secondary.style)
            Spacer()
            Button("Cancel") { Task { await model.cancelVoiceStart() } }
                .jarvisThemeFrame(minHeight: 32)
                .accessibilityLabel("Cancel voice start")
        }.font(.caption2).buttonStyle(.plain)
    }

    private var dictationControls: some View {
        JarvisThemeVStack(spacing: .xSmall) {
            switch model.dictationState {
            case .listening:
                Text(model.repairingAudio ? "Audio changed. Reconnecting…" : "Listening…")
                    .font(.caption2)
                WatchLabelledButton(title: "Stop", systemName: "stop.fill") {
                    Task { await model.stopDictation() }
                }
                .accessibilityHint("Finish dictation and add the words to your draft")
                .accessibilityIdentifier("watch.dictation.stop")
            case .connecting, .finishing:
                Text(model.dictationState == .connecting ? "Preparing microphone…" : "Transcribing…")
                    .font(.caption2)
                WatchLabelledButton(title: "Cancel", systemName: "xmark") { model.cancelDictation() }
                    .accessibilityLabel("Cancel dictation")
            case .idle:
                EmptyView()
            }
        }
        .jarvisPadding(.horizontal, .xSmall)
    }
}
