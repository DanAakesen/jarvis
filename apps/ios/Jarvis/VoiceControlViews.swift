import JarvisCore
import LivePeerPrototype
import SwiftUI

/// The Voice screen's floating footer: the control row, with the typed composer (once the relay offers typing) below
/// it, as in Chat, folded to one row until it is focused so the orb keeps the room above.
///
/// The footer, the composer and each control are views of their own, not builders inside `VoiceScreenView.body`, so
/// each is evaluated on its own call stack instead of nested in the screen's body. This is a structural change to
/// reduce stack pressure on the main thread: a crash opening Voice (TestFlight 252) was in the control row's closure
/// as it was built inside that body. The cause is inferred from the crash trace and not proven on a device.
struct VoiceFooter: View {
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    let fixtureMode: Bool
    let allowsCaptionsToggle: Bool
    let bottomInset: CGFloat
    let hasEntered: Bool
    let isTypedFocused: Binding<Bool>
    @Binding var showsPlus: Bool
    @Binding var expandedWindow: Bool
    let onEnd: () -> Void
    var isOnPicture = false
    /// The camera is shown: the voice actions are compact icons.
    var isCompact = false

    var body: some View {
        VStack(spacing: 0) {
            VoiceWorkRows(model: model, language: language, isOnPicture: isOnPicture)
            VoiceControlRow(
                model: model,
                language: language,
                fixtureMode: fixtureMode,
                allowsCaptionsToggle: allowsCaptionsToggle,
                bottomInset: bottomInset,
                hasEntered: hasEntered,
                showsPlus: $showsPlus,
                expandedWindow: $expandedWindow,
                onEnd: onEnd,
                isCompact: isCompact
            )
            VoiceTypedComposer(
                model: model, language: language, fixtureMode: fixtureMode, isFocused: isTypedFocused
            )
        }
        .environment(\.jarvisFloatsOverPicture, isOnPicture)
    }
}

/// The lookups the relay says are running in this call, each with its own Stop, above the control row. A stop ends that
/// one lookup and nothing else: the call, the audio that is playing, the other lookups and any scroll are untouched, and
/// typing and speaking carry on. A row appears only when this connection's relay advertised stopping, and its outcome
/// is what the relay answered for that exact lookup, or "not confirmed".
struct VoiceWorkRows: View {
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    var isOnPicture = false
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let rows = model.workRows
        if !rows.isEmpty {
            VStack(spacing: theme.spacing.compact) {
                ForEach(rows) { row in
                    VoiceWorkRowView(
                        row: row,
                        language: language,
                        onStop: { model.stopLookup(row) },
                        onDismiss: { model.dismissLookup(row) }
                    )
                    .modifier(VoiceTextGround(isOn: isOnPicture))
                }
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.top, theme.spacing.compact)
            .frame(maxWidth: .infinity)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("voice.work")
        }
    }
}

private struct VoiceWorkRowView: View {
    let row: VoiceWorkControl.Row
    let language: JarvisAppLanguage
    let onStop: () -> Void
    let onDismiss: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private func voice(_ key: JarvisVoiceLocalizationKey) -> String {
        JarvisVoiceLocalization.string(key, language: language)
    }

    private var title: String { "\(voice(.workLookup)) \(row.number)" }

    private var outcomeKey: JarvisVoiceLocalizationKey? {
        switch row.outcome {
        case .waiting: return .workStopping
        case .stopped: return .workStopped
        case .notRunning: return .workNotRunning
        case .notReady: return .workNotReady
        case .unconfirmed: return .workUnconfirmed
        case nil: return nil
        }
    }

    var body: some View {
        HStack(alignment: .center, spacing: theme.spacing.compact) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).jarvisType(.body).foregroundStyle(design.palette.ink)
                if let outcomeKey {
                    Text(voice(outcomeKey)).jarvisType(.caption).foregroundStyle(design.palette.inkMuted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            if row.canStop {
                JarvisLabelledButton(
                    title: voice(.workStop),
                    identifier: "voice.work.stop.\(row.number)",
                    isCompact: true,
                    accessibilityTitle: "\(voice(.workStop)) \(title)",
                    action: onStop
                )
            } else if !row.isRunning {
                JarvisLabelledButton(
                    title: JarvisChatLocalization.string(.dismiss, language: language),
                    identifier: "voice.work.dismiss.\(row.number)",
                    isCompact: true,
                    action: onDismiss
                )
            }
        }
        .accessibilityElement(children: .contain)
    }
}

/// The shared composer, under the control row, once the relay offers typing on this call. It is the Home and Chat
/// composer and folds like Chat's, so a typed message and Send look and behave as they do there. Nothing here
/// touches the microphone, mute or screen context; the model sends the draft into the live call.
struct VoiceTypedComposer: View {
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    let fixtureMode: Bool
    let isFocused: Binding<Bool>

    private func voice(_ key: JarvisVoiceLocalizationKey) -> String {
        JarvisVoiceLocalization.string(key, language: language)
    }

    var body: some View {
        if model.offersTyping {
            let draft = Binding(get: { model.typedDraft }, set: { model.typedDraft = $0 })
            let hasText = !model.typedDraft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            JarvisComposerBar(
                placeholder: voice(.typedPlaceholder),
                draft: draft,
                isFocused: isFocused,
                inputIdentifier: "voice.input",
                collapsesWhenUnfocused: true,
                rimState: model.typedIsSending ? .thinking : (hasText ? .typing : .idle),
                isRimAnimated: !fixtureMode,
                onSubmit: { model.sendTypedMessage() },
                header: { EmptyView() },
                leading: {
                    if isFocused.wrappedValue {
                        // Puts the keyboard away and nothing else: the draft stays, nothing is sent, the call goes on.
                        JarvisComposerIconButton(
                            title: voice(.hideKeyboard),
                            systemImage: "keyboard.chevron.compact.down",
                            identifier: "voice.keyboard.hide",
                            action: { isFocused.wrappedValue = false }
                        )
                    }
                },
                actions: {
                    JarvisComposerTrailingButton(
                        slot: .send,
                        title: voice(.typedSend),
                        identifier: "voice.send",
                        isDisabled: !model.canSendTyped,
                        isBusy: model.typedIsSending,
                        action: { model.sendTypedMessage() }
                    )
                },
                notices: { notices }
            )
        }
    }

    @ViewBuilder
    private var notices: some View {
        if let notice = model.typedNotice {
            JarvisFailureNotice(
                title: voice(notice.localizationKey),
                actionTitle: JarvisChatLocalization.string(.dismiss, language: language),
                action: { model.dismissTypedNotice() }
            )
            .accessibilityIdentifier("voice.typedNotice")
            .accessibilityAddTraits(.updatesFrequently)
        }
        ForEach(model.liveReplyNotices, id: \.messageID) { notice in
            JarvisFailureNotice(
                title: notice.reason == .timeout ? voice(.typedUnanswered) : LiveVoiceCopy.ambiguous,
                actionTitle: JarvisChatLocalization.string(.dismiss, language: language),
                action: { model.dismissLiveReplyNotice(messageID: notice.messageID) }
            )
            .accessibilityIdentifier("voice.liveReplyNotice")
            .accessibilityAddTraits(.updatesFrequently)
        }
        if model.typedReconnecting {
            // Send is off while the call reconnects; say so instead of leaving a dead button.
            JarvisNote(title: voice(.typedReconnecting))
                .accessibilityIdentifier("voice.typedReconnecting")
        }
    }
}

/// The row under the captions, above the composer: CC, mute, add and End. `allowsCaptionsToggle` is the Simulator
/// weather fixture's exception, where CC stays tappable while the other controls are not.
struct VoiceControlRow: View {
    @Environment(\.jarvisTheme) private var theme
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    let fixtureMode: Bool
    let allowsCaptionsToggle: Bool
    let bottomInset: CGFloat
    let hasEntered: Bool
    @Binding var showsPlus: Bool
    @Binding var expandedWindow: Bool
    let onEnd: () -> Void
    var isCompact = false

    var body: some View {
        HStack(spacing: VoiceDesign.controlGap) {
            VoiceCaptionsButton(
                model: model,
                language: language,
                isDimmed: showsPlus && model.callModel != .live,
                allowsTouch: !fixtureMode || allowsCaptionsToggle,
                expandedWindow: $expandedWindow,
                isCompact: isCompact
            )
            VoiceMuteButton(model: model, language: language, allowsTouch: !fixtureMode, isCompact: isCompact)
            VoiceAddButton(
                model: model, language: language, allowsTouch: !fixtureMode, showsPlus: $showsPlus,
                isCompact: isCompact
            )
            VoiceEndButton(
                title: JarvisVoiceLocalization.string(.end, language: language),
                isEnabled: model.canEnd,
                isCompact: isCompact,
                action: onEnd
            )
            .allowsHitTesting(!fixtureMode)
        }
        .padding(.top, VoiceDesign.controlGap)
        .padding(
            .bottom,
            CGFloat(VoiceFooterLayout.controlRowBottomMargin(
                hasComposerBelow: model.offersTyping,
                gapToComposer: Double(VoiceDesign.controlGap),
                bottomMargin: Double(VoiceDesign.controlBottom),
                bottomInset: Double(bottomInset)
            ))
        )
        // The page margin at the sides, so CC and End never reach the screen edges at large text (#2449).
        .padding(.horizontal, theme.spacing.large)
        .frame(maxWidth: .infinity)
        .offset(y: hasEntered ? 0 : VoiceDesign.controlsRise)
        .opacity(hasEntered ? 1 : 0)
        .jarvisAnimation(VoiceDesign.entranceAnimation.delay(VoiceDesign.entranceStagger), value: hasEntered)
        .accessibilityElement(children: .contain)
    }
}

private struct VoiceCaptionsButton: View {
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    let isDimmed: Bool
    let allowsTouch: Bool
    @Binding var expandedWindow: Bool
    let isCompact: Bool

    var body: some View {
        VoiceRoundButton(
            title: JarvisNotesLocalization.string(
                model.isCaptionsEnabled ? .voiceHideCaptions : .voiceShowCaptions, language: language
            ),
            text: "CC",
            tone: model.isCaptionsEnabled ? .on : .normal,
            isEnabled: model.controlsLookLive,
            identifier: "voice.captions",
            isCompact: isCompact
        ) {
            if !model.isCaptionsEnabled && expandedWindow {
                expandedWindow = false
            }
            model.toggleCaptions()
        }
        .opacity(isDimmed ? VoiceDesign.sheetDimmedOpacity : 1)
        .allowsHitTesting(allowsTouch)
    }
}

private struct VoiceMuteButton: View {
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    let allowsTouch: Bool
    let isCompact: Bool

    var body: some View {
        VoiceRoundButton(
            title: JarvisVoiceLocalization.string(model.isMuted ? .unmute : .mute, language: language),
            systemImage: model.isMuted ? "mic.slash.fill" : "mic.fill",
            tone: model.isMuted ? .caution : .normal,
            isEnabled: model.controlsLookLive,
            identifier: "voice.mic",
            isCompact: isCompact
        ) { Task { await model.toggleMute() } }
        .allowsHitTesting(allowsTouch)
    }
}

/// A Realtime call's "+" opens the sheet; a Live call's opens a popup anchored to the button, as Chat's does.
private struct VoiceAddButton: View {
    @Environment(\.jarvisDesign) private var design
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    let allowsTouch: Bool
    @Binding var showsPlus: Bool
    let isCompact: Bool

    private var isLive: Bool { model.callModel == .live }

    var body: some View {
        VoiceRoundButton(
            title: JarvisVoiceLocalization.string(.add, language: language),
            systemImage: isLive && showsPlus ? "xmark" : "plus",
            tone: showsPlus ? .on : .normal,
            isEnabled: model.controlsLookLive,
            identifier: "voice.add",
            isCompact: isCompact
        ) { showsPlus.toggle() }
        .allowsHitTesting(allowsTouch)
        .popover(
            isPresented: Binding(get: { showsPlus && isLive }, set: { if !$0 { showsPlus = false } }),
            attachmentAnchor: .point(.top), arrowEdge: .bottom
        ) {
            LiveVoicePlusMenu(model: model, language: language) { showsPlus = false }
                .presentationCompactAdaptation(.popover)
                .presentationBackground(design.palette.surfaceRaised) // design-guard: allow sheetChrome — the menu is a raised surface, not a sheet
        }
        .onChange(of: model.isSessionActive) { _, active in
            if !active, isLive { showsPlus = false }
        }
    }
}
