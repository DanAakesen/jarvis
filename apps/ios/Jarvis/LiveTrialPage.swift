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

    static let camera = "Camera"
    static let cameraSwitchNote = "Shows your camera to this call as live video from the moment it connects. It cannot be added to a call that has begun."
    static let off = "Off"
    static let preparing = "Preparing"
    static let starting = "Starting"
    static let on = "On"
    static let notOn = "Not on"
    static let startCamera = "Start"
    static let stopCamera = "Stop"
    static let cancelCamera = "Cancel"
    static let tryAgain = "Try again"
    static let openSettings = "Open Settings"
    static let withdrawn = "The host withdrew the camera. End the call and start again to share it."

    static func action(_ action: String) -> String { "\(action) camera" }

    static func problem(_ problem: LiveVideoProblem) -> String {
        switch problem {
        case .notAllowed: "Live does not allow the camera on this call."
        case .noVideo: "This call has no video."
        case .refused: "Live did not accept the camera."
        case .captureFailed: "The camera is unavailable."
        case .endedByHost: "Live stopped the camera. The call goes on."
        case .permissionDenied: "Jarvis cannot use the camera. Turn it on in iPhone Settings."
        case .unavailable, .broadcastEnded: "The camera is not available."
        }
    }

    static func message(_ failure: LiveTrialFailure) -> String {
        switch failure {
        case .signInRequired: "Sign in again to use Live."
        case .microphoneOff: "Microphone access is off. Turn it on in iPhone Settings."
        case .voiceRunning: "End the Voice call first."
        case .unavailable, .notAvailable: "Live is not available right now. Voice works as before."
        case .couldNotStart: "Live could not start on this iPhone. Voice works as before."
        case .couldNotReach: "Could not reach Live. Check the connection and try again."
        case .stopped: "Live was stopped. Start it again to continue."
        case .dropped: "The connection dropped. Start again to continue."
        case .ended: "The call ended."
        }
    }
}

/// Settings > This iPhone > Live trial. The one place a Live 1.2 call is started: nothing connects until Start is
/// pressed, and leaving the page or the app ends the call, so a call nobody can see is never left running. The call is
/// talk and type, with Mute and End, and, when Dan chose the camera before Start, his camera as live video that Live
/// sees as it changes, which he stops and starts himself. Whatever is left unsent goes to Chat when the call ends.
/// Normal Voice is untouched.
struct JarvisSettingsLiveTrialPage: View {
    @Environment(\.scenePhase) private var scenePhase
    private let model = LiveTrialModel.shared
    /// Opens the Usage page on the Live panel with a report read from the server, for an ended call.
    var onOpenLiveUsage: () -> Void = {}

    var body: some View {
        JarvisSettingsPage(title: LiveTrialCopy.title, model: nil, onLeave: { model.leave() }) {
            JarvisSettingsGroupPanel(title: LiveTrialCopy.heading, note: LiveTrialCopy.note) {
                JarvisSettingsRow(title: LiveTrialCopy.status, showsDivider: false) {
                    JarvisStatusMark(kind: statusKind, title: statusTitle)
                }
                if model.isRunning || model.isPreparing {
                    if model.offersCamera { cameraRow }
                } else {
                    JarvisSettingsSwitchRow(
                        title: LiveTrialCopy.camera,
                        note: LiveTrialCopy.cameraSwitchNote,
                        isOn: Binding(get: { model.offersCamera }, set: { model.setOffersCamera($0) }),
                        identifier: "live.cameraSwitch"
                    )
                }
                if model.isLive {
                    JarvisSettingsSwitchRow(
                        title: muteTitle,
                        isOn: Binding(get: { model.isMuted }, set: { _ in model.toggleMute() }),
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

    private var cameraRow: some View {
        let status = model.camera
        return JarvisSettingsRow(title: LiveTrialCopy.camera, error: cameraProblem(status)) {
            JarvisThemeHStack(spacing: .small) {
                JarvisStatusMark(kind: cameraKind(status), title: cameraTitle(status))
                cameraButton(status)
            }
        }
        .accessibilityIdentifier("live.camera")
    }

    // While the call is still connecting, End is the only control: the camera starts with the call.
    @ViewBuilder private func cameraButton(_ status: LiveVideoState.Status) -> some View {
        if status == .problem(.permissionDenied) {
            JarvisLabelledButton(
                title: LiveTrialCopy.openSettings, identifier: "live.camera.settings", isCompact: true
            ) { model.openSettings() }
        } else if model.isLive && status.isBusy {
            let cancels = status == .preparing
            let title = cancels ? LiveTrialCopy.cancelCamera : LiveTrialCopy.stopCamera
            JarvisLabelledButton(
                title: title, identifier: "live.camera.stop", isCompact: true,
                accessibilityTitle: LiveTrialCopy.action(title)
            ) { model.stopCamera() }
        } else if model.canStartCamera {
            let title = status == .off ? LiveTrialCopy.startCamera : LiveTrialCopy.tryAgain
            JarvisLabelledButton(
                title: title, identifier: "live.camera.start", isCompact: true,
                accessibilityTitle: LiveTrialCopy.action(title), role: .primary
            ) { model.startCamera() }
        }
    }

    private func cameraKind(_ status: LiveVideoState.Status) -> JarvisStatusKind {
        switch status {
        case .off: .neutral
        case .preparing, .starting: .running
        case .on: .positive
        case .problem: .critical
        }
    }

    private func cameraTitle(_ status: LiveVideoState.Status) -> String {
        switch status {
        case .off: LiveTrialCopy.off
        case .preparing: LiveTrialCopy.preparing
        case .starting: LiveTrialCopy.starting
        case .on: LiveTrialCopy.on
        case .problem: LiveTrialCopy.notOn
        }
    }

    private func cameraProblem(_ status: LiveVideoState.Status) -> String? {
        guard case let .problem(problem) = status else { return nil }
        return problem == .endedByHost && model.cameraWithdrawn ? LiveTrialCopy.withdrawn : LiveTrialCopy.problem(problem)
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
