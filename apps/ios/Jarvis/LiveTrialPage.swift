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

    static let video = "Video"
    static let videoSwitchNote = "Lets this call see your camera or screen when you start one. It cannot be added to a call that has begun."
    static let videoPanelNote = "One at a time: starting one ends the other. Each stops when you stop it, end the call or leave this page."
    static let noVideo = "This call has no video. End it and start again."
    static let camera = "Camera"
    static let screen = "Screen"
    static let off = "Off"
    static let preparing = "Preparing"
    static let starting = "Starting"
    static let on = "On"
    static let notOn = "Not on"
    static let startVideo = "Start"
    static let stopVideo = "Stop"
    static let cancelVideo = "Cancel"
    static let tryAgain = "Try again"
    static let openSettings = "Open Settings"
    static let screenSheet = "Start the broadcast in the sheet iOS shows."

    static func name(_ source: LiveShareSource) -> String { source == .camera ? camera : screen }

    static func action(_ action: String, _ source: LiveShareSource) -> String { "\(action) \(name(source).lowercased())" }

    static func problem(_ problem: LiveVideoProblem, _ source: LiveShareSource) -> String {
        switch problem {
        case .notAllowed: "Live does not allow this on this call."
        case .noVideo: "This call has no video. End it and start again with video on."
        case .refused: "Live did not accept it."
        case .captureFailed: source == .camera ? "The camera is unavailable." : "The screen could not be captured."
        case .endedByHost: "Live stopped it. The call goes on."
        case .permissionDenied: "Jarvis cannot use the camera. Turn it on in iPhone Settings."
        case .unavailable: "Screen sharing is not available in this build."
        case .broadcastEnded: "The screen recording stopped."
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
/// talk and type, with Mute and End, and, when Dan offered the call video before Start, a camera or the screen that he
/// starts and stops himself and that Live sees as it changes. Whatever is left unsent goes to Chat when the call ends.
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
                JarvisSettingsSwitchRow(
                    title: LiveTrialCopy.video,
                    note: model.isRunning || model.isPreparing ? nil : LiveTrialCopy.videoSwitchNote,
                    isOn: Binding(get: { model.offersVideo }, set: { model.setOffersVideo($0) }),
                    isDisabled: model.isRunning || model.isPreparing,
                    identifier: "live.videoSwitch"
                )
                if model.isLive {
                    JarvisSettingsSwitchRow(
                        title: muteTitle,
                        isOn: Binding(get: { model.isMuted }, set: { _ in model.toggleMute() }),
                        identifier: "live.mute"
                    )
                }
            }
            notices
            if model.hasVideo { videoPanel }
            if model.isLive { typing }
            controls
        }
        .background {
            VoiceSystemBroadcastPicker(
                accessibilityLabel: JarvisVoiceLocalization.string(.broadcastPicker),
                presentationToken: model.broadcastPickerToken
            )
            .frame(width: 1, height: 1) // design-guard: allow numericFrame — hidden system screen-sharing picker
            .opacity(0.01)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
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
        if model.isLive && model.offersVideo && !model.hasVideo {
            JarvisNote(title: LiveTrialCopy.noVideo)
                .accessibilityIdentifier("live.noVideo")
        }
        if model.movedToChat {
            JarvisNote(title: LiveTrialCopy.inChat)
                .accessibilityIdentifier("live.inChat")
        }
    }

    private var videoPanel: some View {
        JarvisSettingsGroupPanel(title: LiveTrialCopy.video, note: LiveTrialCopy.videoPanelNote) {
            videoRow(.camera, showsDivider: false)
            videoRow(.screen, showsDivider: true)
        }
    }

    private func videoRow(_ source: LiveShareSource, showsDivider: Bool) -> some View {
        let status = model.video.status(source)
        return JarvisSettingsRow(
            title: LiveTrialCopy.name(source),
            note: status == .preparing && source == .screen ? LiveTrialCopy.screenSheet : nil,
            error: videoProblem(status, source),
            showsDivider: showsDivider
        ) {
            JarvisThemeHStack(spacing: .small) {
                JarvisStatusMark(kind: videoKind(status), title: videoTitle(status))
                videoButton(source, status)
            }
        }
        .accessibilityIdentifier("live.\(LiveTrialCopy.name(source).lowercased())")
    }

    @ViewBuilder private func videoButton(_ source: LiveShareSource, _ status: LiveVideoState.Status) -> some View {
        let name = LiveTrialCopy.name(source).lowercased()
        if source == .camera && status == .problem(.permissionDenied) {
            JarvisLabelledButton(
                title: LiveTrialCopy.openSettings, identifier: "live.\(name).settings", isCompact: true
            ) { model.openSettings() }
        } else if status.isBusy {
            let cancels = status == .preparing
            JarvisLabelledButton(
                title: cancels ? LiveTrialCopy.cancelVideo : LiveTrialCopy.stopVideo,
                identifier: "live.\(name).stop", isCompact: true,
                accessibilityTitle: LiveTrialCopy.action(cancels ? LiveTrialCopy.cancelVideo : LiveTrialCopy.stopVideo, source)
            ) { model.stopVideo(source) }
        } else {
            let retries = status != .off
            JarvisLabelledButton(
                title: retries ? LiveTrialCopy.tryAgain : LiveTrialCopy.startVideo,
                identifier: "live.\(name).start", isCompact: true,
                accessibilityTitle: LiveTrialCopy.action(retries ? LiveTrialCopy.tryAgain : LiveTrialCopy.startVideo, source),
                role: .primary
            ) { model.startVideo(source) }
        }
    }

    private func videoKind(_ status: LiveVideoState.Status) -> JarvisStatusKind {
        switch status {
        case .off: .neutral
        case .preparing, .starting: .running
        case .on: .positive
        case .problem: .critical
        }
    }

    private func videoTitle(_ status: LiveVideoState.Status) -> String {
        switch status {
        case .off: LiveTrialCopy.off
        case .preparing: LiveTrialCopy.preparing
        case .starting: LiveTrialCopy.starting
        case .on: LiveTrialCopy.on
        case .problem: LiveTrialCopy.notOn
        }
    }

    private func videoProblem(_ status: LiveVideoState.Status, _ source: LiveShareSource) -> String? {
        guard case let .problem(problem) = status else { return nil }
        return LiveTrialCopy.problem(problem, source)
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
