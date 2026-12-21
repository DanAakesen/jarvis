import JarvisCore
import LivePeerPrototype
import SwiftUI

private enum LiveTrialCopy {
    static let title = "Live trial"
    static let heading = "Live call"
    static let note = "A separate trial of the Live voice. It starts only when you press Start, and it ends when you leave this page or the app. Voice works as before."
    static let status = "Status"
    static let start = "Start"
    static let connecting = "Connecting"
    static let live = "Live"
    static let degraded = "Live, degraded"
    static let muted = "Live, muted"
    static let idle = "Not started"
    static let ended = "Ended"
    static let endedNote = "Ended on this iPhone. The provider confirms closure separately, so check Live usage for a fresh report."
    static let checkUsage = "Check Live usage"
    static let voiceBusy = "End the Voice call first. Live and Voice cannot share the microphone."
    static let inChat = "Your unsent words are in Chat."
    static let ambiguous = "A reply may exist. Check the conversation in Chat."

    static func message(_ failure: LiveTrialFailure) -> String {
        switch failure {
        case .signInRequired: "Sign in again to use Live."
        case .microphoneOff: "Microphone access is off. Turn it on in iPhone Settings."
        case .voiceRunning: "End the Voice call first."
        case .unavailable, .notAvailable: "Live is not available right now. Voice works as before."
        case .couldNotStart: "Live could not start on this iPhone. Voice works as before."
        case .couldNotReach: "Could not reach Live. Check the connection and try again."
        case .noAudioLink: "Live answered, but the audio link did not come up, so the call was ended. Check the connection and try again."
        case .stopped: "Live was stopped. Start it again to continue."
        case .dropped: "The connection dropped. Start again to continue."
        case .ended: "The call ended."
        }
    }
}

/// Settings > This iPhone > Live trial. The one place a Live 1.2 call is started: nothing connects until Start is
/// pressed, and leaving the page or the app ends the call, so a call nobody can see is never left running. The call is
/// talk and type, with Mute and End; whatever is left unsent goes to Chat when the call ends. Normal Voice is untouched.
struct JarvisSettingsLiveTrialPage: View {
    @Environment(\.scenePhase) private var scenePhase
    private let model = LiveTrialModel.shared
    /// Opens the Usage page on the Live panel with a report read from the server, for an ended call.
    var onOpenLiveUsage: () -> Void = {}

    var body: some View {
        JarvisSettingsPage(title: LiveTrialCopy.title, model: nil, onLeave: { model.leave() }) {
            JarvisSettingsGroupPanel(title: LiveTrialCopy.heading, note: LiveTrialCopy.note) {
                JarvisSettingsRow(title: LiveTrialCopy.status, showsDivider: model.isLive) {
                    JarvisStatusMark(kind: statusKind, title: statusTitle)
                }
                if model.isLive {
                    JarvisSettingsSwitchRow(
                        title: muteTitle,
                        isOn: Binding(get: { model.isMuted }, set: { _ in model.toggleMute() }),
                        showsDivider: false,
                        identifier: "live.mute"
                    )
                }
            }
            notices
            if model.isLive { typing }
            controls
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { model.leave() }
        }
    }

    @ViewBuilder private var notices: some View {
        if let failure = model.failure {
            JarvisFailureNotice(title: LiveTrialCopy.message(failure))
                .accessibilityIdentifier("live.failure")
        } else if model.voiceIsBusy && !model.isRunning {
            JarvisNote(title: LiveTrialCopy.voiceBusy)
                .accessibilityIdentifier("live.voiceBusy")
        }
        if model.movedToChat {
            JarvisNote(title: LiveTrialCopy.inChat)
                .accessibilityIdentifier("live.inChat")
        }
    }

    @ViewBuilder private var typing: some View {
        JarvisComposer(
            placeholder: voice(.typedPlaceholder),
            text: Binding(get: { model.draft }, set: { model.setDraft($0) }),
            isBusy: model.isSending,
            onSend: { model.send() },
            hideKeyboardTitle: voice(.hideKeyboard)
        )
        if !model.isTypingAvailable {
            JarvisNote(title: voice(.typedReconnecting))
                .accessibilityIdentifier("live.typedReconnecting")
        }
        if let notice = model.typedNotice {
            JarvisFailureNotice(
                title: voice(notice.localizationKey),
                actionTitle: JarvisChatLocalization.string(.dismiss),
                action: { model.dismissTypedNotice() }
            )
            .accessibilityIdentifier("live.typedNotice")
        }
        ForEach(model.replyNotices, id: \.messageID) { notice in
            JarvisFailureNotice(
                title: notice.reason == .timeout ? voice(.typedUnanswered) : LiveTrialCopy.ambiguous,
                actionTitle: JarvisChatLocalization.string(.dismiss),
                action: { model.dismissReplyNotice(messageID: notice.messageID) }
            )
            .accessibilityIdentifier("live.replyNotice")
        }
    }

    @ViewBuilder private var controls: some View {
        if model.isRunning || model.isPreparing {
            JarvisLabelledButton(
                title: voice(.end), identifier: "live.end", isFullWidth: true, role: .danger
            ) { model.end() }
        } else {
            if model.hasEnded {
                JarvisNote(title: LiveTrialCopy.endedNote)
                    .accessibilityIdentifier("live.endedNote")
                JarvisLabelledButton(
                    title: LiveTrialCopy.checkUsage, identifier: "live.checkUsage", isFullWidth: true
                ) { onOpenLiveUsage() }
            }
            JarvisLabelledButton(
                title: LiveTrialCopy.start, identifier: "live.start", isDisabled: !model.canStart,
                isFullWidth: true, role: .primary
            ) { model.start() }
        }
    }

    private var statusKind: JarvisStatusKind {
        if model.isConnecting { return .running }
        switch model.phase {
        case .live: return model.isMuted ? .neutral : .positive
        case .degraded: return .caution
        default: return .neutral
        }
    }

    private var statusTitle: String {
        if model.isConnecting { return LiveTrialCopy.connecting }
        switch model.phase {
        case .live: return model.isMuted ? LiveTrialCopy.muted : LiveTrialCopy.live
        case .degraded: return LiveTrialCopy.degraded
        case .ended, .fellBack: return LiveTrialCopy.ended
        default: return LiveTrialCopy.idle
        }
    }

    private var muteTitle: String { voice(.mute) }

    private func voice(_ key: JarvisVoiceLocalizationKey) -> String { JarvisVoiceLocalization.string(key) }
}
