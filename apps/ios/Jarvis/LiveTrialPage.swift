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
    static let videoNote = "Shows live video of your camera or your screen to this call, from the moment it connects. Only the one you choose, and it cannot be changed during the call."
    static let camera = "Camera"
    static let screen = "Screen"
    static let off = "Off"
    static let preparing = "Preparing"
    static let starting = "Starting"
    static let on = "On"
    static let noPictureTitle = "No picture"
    static let notOn = "Not on"
    static let startShare = "Start"
    static let stopShare = "Stop"
    static let cancelShare = "Cancel"
    static let tryAgain = "Try again"
    static let openSettings = "Open Settings"
    static let screenSheet = "Start the broadcast in the sheet iOS shows."

    static func name(_ source: LiveShareSource) -> String { source == .camera ? camera : screen }

    static func action(_ action: String, _ source: LiveShareSource) -> String { "\(action) \(name(source).lowercased())" }

    static func withdrawn(_ source: LiveShareSource) -> String {
        "The host withdrew the \(name(source).lowercased()). End the call and start again to share it."
    }

    // Only the camera is checked: a screen that is not changing sends no frames, and that is not a fault.
    static func noPicture(_ fault: LiveVideoFault) -> String {
        switch fault {
        case .notAccepted: "Live did not take the camera's video in the call. Live cannot see anything."
        case .noTrack: "The camera is not attached to the call. Live cannot see anything."
        case .trackOff: "The camera's video is switched off in the call. Live cannot see anything."
        case .noCapture: "The camera is not giving a picture. Live cannot see anything."
        case .notEncoded: "The picture is not being prepared to send. Live cannot see anything."
        case .notSent: "The picture is not leaving this iPhone. Live cannot see anything."
        }
    }

    // Counts and the track's state only, with a dash for a number the library did not give. No frame and no call text.
    static func cameraFacts(_ sample: LiveVideoFlowSample) -> String {
        func count(_ value: Int?) -> String { value.map { $0.formatted() } ?? "-" }
        func bytes(_ value: Int?) -> String {
            value.map { Int64($0).formatted(.byteCount(style: .file)) } ?? "-"
        }
        var parts = [
            "Captured \(count(sample.captured))", "encoded \(count(sample.encoded))", "sent \(bytes(sample.sentBytes))",
        ]
        switch sample.track {
        case .detached: parts.append("no track")
        case .disabled: parts.append("track off")
        case .ended: parts.append("track ended")
        case .live, nil: break
        }
        return parts.joined(separator: " · ")
    }

    static func problem(_ problem: LiveVideoProblem, _ source: LiveShareSource) -> String {
        switch problem {
        case .notAllowed: "Live does not allow the \(name(source).lowercased()) on this call."
        case .noVideo: "This call has no video."
        case .refused: "Live did not accept the \(name(source).lowercased())."
        case .captureFailed: source == .camera ? "The camera is unavailable." : "The screen could not be captured."
        case .endedByHost: "Live stopped the \(name(source).lowercased()). The call goes on."
        case .permissionDenied: "Jarvis cannot use the camera. Turn it on in iPhone Settings."
        case .unavailable: source == .camera ? "The camera is not available." : "Screen sharing is not available in this build."
        case .broadcastEnded: "The screen recording stopped."
        case .broadcastBusy: "Another screen recording is running. Stop it, then try again."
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
/// talk and type, with Mute and End, and, when Dan chose Camera or Screen before Start, that one source as live video
/// that Live sees as it changes, which he stops and starts himself. The call shares only the source it was started with.
/// Whatever is left unsent goes to Chat when the call ends. Normal Voice is untouched.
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
                JarvisSettingsChoiceRow(
                    title: LiveTrialCopy.video,
                    note: model.isRunning || model.isPreparing ? nil : LiveTrialCopy.videoNote,
                    options: [
                        (value: Self.offValue, title: LiveTrialCopy.off),
                        (value: LiveShareSource.camera.rawValue, title: LiveTrialCopy.camera),
                        (value: LiveShareSource.screen.rawValue, title: LiveTrialCopy.screen),
                    ],
                    selection: (model.callSource ?? model.shareChoice)?.rawValue ?? Self.offValue,
                    isDisabled: model.isRunning || model.isPreparing,
                    identifier: "live.video",
                    onSelect: { model.setShareChoice(LiveShareSource(rawValue: $0)) }
                )
                if let source = model.callSource { shareRow(source) }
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

    private static let offValue = "off"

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

    private func shareRow(_ source: LiveShareSource) -> some View {
        let status = model.shareStatus
        let name = LiveTrialCopy.name(source)
        return JarvisSettingsRow(
            title: name,
            note: shareNote(status, source),
            error: shareProblem(status, source)
        ) {
            JarvisThemeHStack(spacing: .small) {
                JarvisStatusMark(kind: shareKind(status), title: shareTitle(status))
                shareButton(source, status)
            }
        }
        .accessibilityIdentifier("live.\(name.lowercased())")
    }

    // While the call is still connecting, End is the only control: the source starts with the call.
    @ViewBuilder private func shareButton(_ source: LiveShareSource, _ status: LiveVideoState.Status) -> some View {
        let name = LiveTrialCopy.name(source).lowercased()
        if source == .camera && status == .problem(.permissionDenied) {
            JarvisLabelledButton(
                title: LiveTrialCopy.openSettings, identifier: "live.\(name).settings", isCompact: true
            ) { model.openSettings() }
        } else if model.isLive && status.isBusy {
            let title = status == .preparing ? LiveTrialCopy.cancelShare : LiveTrialCopy.stopShare
            JarvisLabelledButton(
                title: title, identifier: "live.\(name).stop", isCompact: true,
                accessibilityTitle: LiveTrialCopy.action(title, source)
            ) { model.stopShare() }
        } else if model.canStartShare {
            let title = status == .off ? LiveTrialCopy.startShare : LiveTrialCopy.tryAgain
            JarvisLabelledButton(
                title: title, identifier: "live.\(name).start", isCompact: true,
                accessibilityTitle: LiveTrialCopy.action(title, source), role: .primary
            ) { model.startShare() }
        }
    }

    private func shareKind(_ status: LiveVideoState.Status) -> JarvisStatusKind {
        switch status {
        case .off: .neutral
        case .preparing, .starting: .running
        case .on: .positive
        case .noPicture: .caution
        case .problem: .critical
        }
    }

    private func shareTitle(_ status: LiveVideoState.Status) -> String {
        switch status {
        case .off: LiveTrialCopy.off
        case .preparing: LiveTrialCopy.preparing
        case .starting: LiveTrialCopy.starting
        case .on: LiveTrialCopy.on
        case .noPicture: LiveTrialCopy.noPictureTitle
        case .problem: LiveTrialCopy.notOn
        }
    }

    private func shareNote(_ status: LiveVideoState.Status, _ source: LiveShareSource) -> String? {
        if status == .preparing && source == .screen { return LiveTrialCopy.screenSheet }
        guard source == .camera, let facts = model.cameraFacts else { return nil }
        return LiveTrialCopy.cameraFacts(facts)
    }

    private func shareProblem(_ status: LiveVideoState.Status, _ source: LiveShareSource) -> String? {
        if case let .noPicture(fault) = status { return LiveTrialCopy.noPicture(fault) }
        guard case let .problem(problem) = status else { return nil }
        return problem == .endedByHost && model.shareWithdrawn
            ? LiveTrialCopy.withdrawn(source) : LiveTrialCopy.problem(problem, source)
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
