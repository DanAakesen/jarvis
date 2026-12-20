import JarvisCore
import SwiftUI

/// The Voice screen's floating footer: the typed composer (once the relay offers typing) above the control row.
///
/// The footer, the composer and each control are views of their own, not builders inside `VoiceScreenView.body`. As
/// builders they were built inside the screen's body call (the GeometryReader closure, the footer modifier, the
/// VStack and the HStack closure of the row), so that one call stack held the whole screen's values and the
/// composer's while the row's closure, a frame of several KB, was still to run. Opening Voice from Chat or Home
/// overflowed the phone's 1 MB main thread there (`___chkstk_darwin` in the row's HStack closure, TestFlight 252).
/// As views, SwiftUI evaluates each body on its own, shallow call stack.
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

    var body: some View {
        VStack(spacing: 0) {
            VoiceTypedComposer(
                model: model, language: language, fixtureMode: fixtureMode, isFocused: isTypedFocused
            )
            VoiceControlRow(
                model: model,
                language: language,
                fixtureMode: fixtureMode,
                allowsCaptionsToggle: allowsCaptionsToggle,
                bottomInset: bottomInset,
                hasEntered: hasEntered,
                showsPlus: $showsPlus,
                expandedWindow: $expandedWindow,
                onEnd: onEnd
            )
        }
    }
}

/// The shared composer, above the control row, once the relay offers typing on this call. It is the Home and Chat
/// composer, so a typed message and Send look and behave as they do there. Nothing here touches the microphone, mute
/// or screen context; the model sends the draft into the live call.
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
                rimState: model.typedInput.isSending ? .thinking : (hasText ? .typing : .idle),
                isRimAnimated: !fixtureMode,
                onSubmit: { model.sendTypedMessage() },
                header: { EmptyView() },
                leading: { EmptyView() },
                actions: {
                    JarvisComposerTrailingButton(
                        slot: .send,
                        title: voice(.typedSend),
                        identifier: "voice.send",
                        isDisabled: !model.canSendTyped,
                        isBusy: model.typedInput.isSending,
                        action: { model.sendTypedMessage() }
                    )
                },
                notices: { notices }
            )
        }
    }

    @ViewBuilder
    private var notices: some View {
        if let notice = model.typedInput.notice {
            JarvisFailureNotice(
                title: voice(notice.localizationKey),
                actionTitle: JarvisChatLocalization.string(.dismiss, language: language),
                action: { model.dismissTypedNotice() }
            )
            .accessibilityIdentifier("voice.typedNotice")
            .accessibilityAddTraits(.updatesFrequently)
        }
        if model.typedReconnecting {
            // Send is off while the call reconnects; say so instead of leaving a dead button.
            JarvisNote(title: voice(.typedReconnecting))
                .accessibilityIdentifier("voice.typedReconnecting")
        }
    }
}

/// The row under the captions: CC, mute, add and End. `allowsCaptionsToggle` is the Simulator weather fixture's
/// exception, where CC stays tappable while the other controls are not.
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

    var body: some View {
        HStack(spacing: VoiceDesign.controlGap) {
            VoiceCaptionsButton(
                model: model,
                language: language,
                isDimmed: showsPlus,
                allowsTouch: !fixtureMode || allowsCaptionsToggle,
                expandedWindow: $expandedWindow
            )
            VoiceMuteButton(model: model, language: language, allowsTouch: !fixtureMode)
            VoiceAddButton(model: model, language: language, allowsTouch: !fixtureMode, showsPlus: $showsPlus)
            VoiceEndButton(
                title: JarvisVoiceLocalization.string(.end, language: language),
                isEnabled: model.canEnd,
                action: onEnd
            )
            .allowsHitTesting(!fixtureMode)
        }
        .padding(.top, VoiceDesign.controlGap)
        .padding(.bottom, max(0, VoiceDesign.controlBottom - bottomInset))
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

    var body: some View {
        VoiceRoundButton(
            title: JarvisNotesLocalization.string(
                model.isCaptionsEnabled ? .voiceHideCaptions : .voiceShowCaptions, language: language
            ),
            text: "CC",
            tone: model.isCaptionsEnabled ? .on : .normal,
            isEnabled: model.controlsLookLive,
            identifier: "voice.captions"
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

    var body: some View {
        VoiceRoundButton(
            title: JarvisVoiceLocalization.string(model.isMuted ? .unmute : .mute, language: language),
            systemImage: model.isMuted ? "mic.slash.fill" : "mic.fill",
            tone: model.isMuted ? .caution : .normal,
            isEnabled: model.controlsLookLive,
            identifier: "voice.mic"
        ) { Task { await model.toggleMute() } }
        .allowsHitTesting(allowsTouch)
    }
}

private struct VoiceAddButton: View {
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    let allowsTouch: Bool
    @Binding var showsPlus: Bool

    var body: some View {
        VoiceRoundButton(
            title: JarvisVoiceLocalization.string(.add, language: language),
            systemImage: "plus",
            tone: showsPlus ? .on : .normal,
            isEnabled: model.controlsLookLive,
            identifier: "voice.add"
        ) { showsPlus.toggle() }
        .allowsHitTesting(allowsTouch)
    }
}
