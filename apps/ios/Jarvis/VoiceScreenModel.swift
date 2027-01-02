import AVFoundation
import Combine
import Foundation
import JarvisCore
import LivePeerPrototype
import Observation
import UIKit

@MainActor
@Observable
final class VoiceScreenModel: ObservableObject, VoiceLiveActivityControlling {
    static let shared = VoiceScreenModel()

    // StateObject owns the lifetime; views observe individual fields, not objectWillChange.
    private(set) var voiceState: VoiceSessionState = .idle {
        didSet {
            // Connecting again, reconnecting, a failure or the end: the server starts its tool count again at zero.
            switch voiceState {
            case .listening, .thinking, .speaking: break
            case .idle, .connecting, .reconnecting, .failed, .ended: clearToolActivity()
            }
            // A minimised call that ends or fails by itself gives the composer back at once, and says so.
            guard isMinimized, !isSessionActive else { return }
            isMinimized = false
            stoppedWhileMinimized = true
        }
    }
    /// The call ended or failed while minimised, not by the owner's End: Home and Chat show a notice above the
    /// composer until the owner opens voice or starts a new call.
    private(set) var stoppedWhileMinimized = false
    /// A Live call ended on a fault and its usage has not been opened yet: Chat, Home and Voice offer "Check Live
    /// usage" without starting Voice again. It lasts until the usage page is opened, a new call starts, or the
    /// signed-in account changes.
    var liveUsageCheckOffered: Bool { liveUsageOffer.isOffered }
    private var liveUsageOffer = VoiceLiveUsageOffer()
    private(set) var connectionPresentationState: VoiceConnectionPresentationState = .connected
    private(set) var microphoneDenied = false
    /// The system says the microphone is off for Jarvis (`refreshMicrophonePermissionState`).
    private(set) var microphoneAccessOff = false
    private(set) var signInRequired = false
    private(set) var isAudioReady = false
    private(set) var isMuted = false
    private(set) var isOnSpeaker = false
    private(set) var isCaptionsEnabled = false
    private(set) var isMinimized = false
    /// When the current call began: the minimised bar shows its time.
    private(set) var sessionStartedAt: Date?
    private(set) var returnToChatRequested = false
    private(set) var isCameraEnabled = false
    /// True from the tap on "Enable video" until the camera runs or fails; the line already says "Camera on".
    private(set) var isCameraStarting = false
    private(set) var cameraUnavailable = false
    /// The system paused the camera (a call, another app); the preview holds its last frame.
    private(set) var isCameraInterrupted = false
    private(set) var cameraPosition: AVCaptureDevice.Position = .back
    /// The zoom choices of the Realtime camera and what it frames; nil while there is none.
    private(set) var cameraFraming: CameraFraming?
    // The last switch failed and the old camera is still the one on.
    private(set) var cameraSwitchFailed = false
    @ObservationIgnored private var videoZoomOrigin = 1.0
    private(set) var isTorchOn = false
    private(set) var cameraPermissionDenied = false
    private var screenInspections: [String: Task<Void, Never>] = [:]
    private var screenBroadcast: VoiceScreenBroadcast? {
        didSet {
            oldValue?.invalidate()
            for inspection in screenInspections.values { inspection.cancel() }
            screenInspections.removeAll()
        }
    }
    var isScreenSharing: Bool { screenBroadcast != nil }
    private(set) var stoppedScreenID: String?
    @ObservationIgnored private var callScreenShare = VoiceCallScreenShare()
    /// A Realtime call watches the shared screen itself from its start until it ends, also while minimised. A Live
    /// call reads only the broadcast it asked for, so it takes nothing from Chat.
    var watchesSharedScreen: Bool { callModel == .realtime && (isStarting || isSessionActive) }
    private(set) var visualInputUnavailable = false
    private(set) var captions = VoiceCaptions()
    var userCaption: String { captions.user }
    var assistantCaption: String { captions.assistant }
    var captionEntries: [VoiceCaptionEntry] { captions.entries }
    private(set) var errorMessage: String?
    private(set) var camera: VoiceCameraCapture? {
        didSet { cameraFraming = camera?.framing }
    }
    /// Images and video frames handed to the assistant this session, newest last, shown with the transcript.
    private(set) var sentMedia: [VoiceSentMedia] = []
    /// True while Jarvis runs a tool for the current turn, so the orb acts (#2323) and the state line says Working
    /// (#2498): from the relay's `jarvis.voice.tool.started` and `.finished`, or a Live call's running work, through
    /// `VoiceToolActivity`, which also lets a lost finish lapse and keeps a quick tool on screen for a moment.
    private(set) var isRunningTool = false
    /// True only while a tool is actually running (without `VoiceToolActivity.minimumShown`'s 1 s visual floor), so
    /// follow-up "Previous result" tracking starts and ends with real tool work and catches back-to-back runs.
    private(set) var isActivelyRunningTool = false {
        didSet {
            guard isActivelyRunningTool != oldValue else { return }
            onActiveToolWorkChange?(isActivelyRunningTool)
        }
    }
    @ObservationIgnored var onActiveToolWorkChange: ((Bool) -> Void)?
    private var toolActivity = VoiceToolActivity()
    private var toolLapseTask: Task<Void, Never>?
#if DEBUG && targetEnvironment(simulator)
    @ObservationIgnored private var fixtureCaptionStreamTask: Task<Void, Never>?
    @ObservationIgnored private var startedFixtureCaptionStream = false
#endif
    /// Simulator screenshots only: opens the plus sheet on launch.
    private(set) var screenshotOpensPlus = false
    /// Simulator screenshots only: the live video is shown expanded on launch.
    private(set) var screenshotVideoExpanded = false

    private let screenshotConnectionLost: Bool
    private var audio = VoiceAudioEngine()
    private let mapSpeech = JarvisAppleMapsSpeech()
    private let liveActivity = VoiceLiveActivityController()
    @ObservationIgnored private(set) var liveActivitySessionID: UUID? {
        didSet {
            if liveActivitySessionID == nil, VoiceLiveActivityActions.session === self {
                VoiceLiveActivityActions.session = nil
            }
        }
    }
    private let screenShareBridge = VoiceScreenShareBridge()
    @ObservationIgnored private var audioRouteObserver: AnyCancellable?
    @ObservationIgnored private var cameraBackgroundObserver: AnyCancellable?
    @ObservationIgnored private var cameraFramingObserver: AnyCancellable?
    /// Bound to one Live call: created when it starts and dropped by every path that ends it. It hears Dan leaving the app
    /// and the phone locking (`liveAppLeft`, `LiveVoiceCall.phoneLocked`).
    @ObservationIgnored private var liveBackgroundObserver: AnyCancellable?
    /// Chat's "Enable video" opens Voice with the camera on: the screen starts it once the session is up.
    var startsWithCamera = false
    private var captureTask: Task<Void, Never>?
    private var captureReadinessTask: Task<Void, Never>?
    private var interruptionTimeoutTask: Task<Void, Never>?
    private var screenShareMonitorTask: Task<Void, Never>?
    var carPlayConnected = false
    private var startedFromCarPlay = false
    /// The Realtime call's settings from its `ready`, so a Retry that opens a new client stays on them.
    private var callSettings: VoiceCallSettings?
    private var sessionClient: VoiceSessionClient?
    private var httpClient: JarvisClient?
    private var voiceSessionID: String?
    var conversationID: String? { callModel == .live ? live.conversationID : voiceSessionID }
    private var liveStreamTask: Task<Void, Never>?
    private var activeResponseID: String?
    /// The picture taken in the camera screen, shown in the window slot while and after it goes to Jarvis.
    private(set) var photoSlot = VoicePhotoSlot()
    var sharedPhoto: Data? { photoSlot.photo }
    private var sessionGeneration = 0
    private var isStarting = false
    /// One Voice start at a time reads this device's setting. It is the gate between the tap and the microphone, so a
    /// second tap, End, or an answer that arrives late opens nothing.
    @ObservationIgnored private let startResolver = VoiceStartResolver()
    /// Held while Dan's start is under way, so the app's own reads wait for it (`JarvisStartPriority`).
    @ObservationIgnored private var startHold: JarvisStartPriority.Hold?
    @ObservationIgnored private var callHold: JarvisStartPriority.Hold?
    /// Awaited before that read, so a choice still being saved in Settings is the one the call uses.
    @ObservationIgnored var beforeVoiceRead: (@MainActor () async throws -> Void)?
    /// True after a start was refused (Live 1.2 chosen but not available, or the setting could not be read). Coming back
    /// to the app never retries it: a start is only ever Dan's tap, with a fresh read.
    private var startRefused = false
    /// True when that refused start had a Home message staged and dropped it. The screen's Start voice again then says it
    /// starts without the message (`retryStartsWithoutHomeMessage`) instead of implying the message is still waiting.
    private var refusedStartDroppedHomeMessage = false
    /// True from Dan's End until the next start of his own. A recovery that was decided before End arrived, or a
    /// screen that comes back to the front afterwards, starts nothing (`VoiceRecovery`).
    private var endedByDan = false
    /// The screen's one automatic start, owed to Dan's opening of Voice. It is kept here, not in the screen, because the
    /// screen is built again for every new session: signing in again is not an opening, so after a session change the
    /// screen rests and offers Start voice (`awaitsStart`) until Dan taps it (`VoiceAutomaticStart`).
    private var automaticStart = VoiceAutomaticStart()
    /// A call stopped for lost access was never confirmed closed. It outlives the next sign-in's reset; Dan's own
    /// start or End dismisses it.
    @ObservationIgnored private var closeUnconfirmed = false
    /// Moves on at Dan's start and End, so a late answer about an older call writes nothing over them.
    @ObservationIgnored private var ownerActions = 0
    private var connectionPresentationMachine = VoiceConnectionPresentationStateMachine()
    private var interruptionMachine = VoiceAudioInterruptionStateMachine()
    private var isAudioInterrupted = false
    private var stateBeforeInterruption: VoiceSessionState?
    private var isEnding = false
    private var screenshotState: VoiceSessionState?
    private var sessionReportsSpeech = false
    private var relayThinking = false
    /// What the owner has typed into the call. It lives here so it survives minimising and a dropped connection;
    /// it clears only when the relay confirms the message is saved and the text has not changed since. In a Live call
    /// the call's own draft is the one that counts: this one follows it, and what is typed here goes to it.
    var typedDraft = ComposerDraft() {
        didSet {
            guard liveTracking, !liveSuppress, typedDraft.text != oldValue.text else { return }
            live.setDraft(typedDraft.text)
        }
    }
    private(set) var typedInput = VoiceTypedInput()
    private(set) var typedOffered = false
    /// The voice this screen's call uses, chosen once when the call starts from the server's Voice model and kept
    /// until the call is over, so changing the setting never moves a call that is running.
    private(set) var callModel: VoiceModelChoice = .realtime
    private let live = LiveVoiceCall.shared
    // What follows the Live call: `liveTracking` is true from its start to Dan's End, `liveSuppress` holds the draft
    // mirror still while it is written, and `isSyncingLive` stops a change made by the mirror from starting another.
    @ObservationIgnored private var liveTracking = false
    /// This Live call has been heard once, so proving the microphone again after an unmute does not dim its controls.
    @ObservationIgnored private var liveWasHeard = false
    @ObservationIgnored private var liveSuppress = false
    @ObservationIgnored private var isSyncingLive = false
    @ObservationIgnored private var liveActivityStarted = false
    /// The lookups this call's relay lists as running and each stop Dan asked for. It is the actor's snapshot of this
    /// connection only (nothing is kept across a drop, a new call or another account), is separate from typed input,
    /// audio and Live, and is empty unless the relay advertised that it can stop a lookup.
    private(set) var work = VoiceWorkControl()
    var workRows: [VoiceWorkControl.Row] { work.rows }
    private var typedReceiptTask: Task<Void, Never>?
    /// The read of the owner's History that settles a typed press a dropped connection left unknown.
    private var typedHistoryTask: Task<Void, Never>?
    /// The draft as the latest Send left it. A stored press clears the draft only while this still holds.
    private var typedPressClaim: VoicePressClaim?
    /// Names the latest Send, so a timer or a failure from an earlier one cannot cancel or settle a newer one.
    private var typedSendSerial = 0
    /// The words and the uncertainty a call that ended or failed leaves for Chat. Held in memory only, taken once by
    /// a Chat of the same signed-in session (content epoch), and dropped synchronously when that session is replaced.
    private var typedHandoffInbox = VoiceTypedHandoffInbox()
    /// The epoch the running call belongs to. A call that outlives its session finds the inbox refusing it.
    private var sessionHandoffEpoch: Int?
    /// The Chat a call was opened from, staged by that Chat just before Voice opens and taken once when the call
    /// starts. Home, CarPlay, the Watch and Intents stage nothing, so such a call has no originating Chat and no Chat
    /// is ever inferred for it later.
    private var stagedLaunchOrigin: VoiceHeldPress.LaunchOrigin?
    /// The Home message Dan opened Voice from, staged by Home just before it opens Voice and taken once by a Live call's
    /// start: its id and revision, never its text, and only the message Home was showing as selected and current. A
    /// Realtime call, the Watch and CarPlay never take it. A start that was refused before any call spends it too, as does
    /// a Live start that took it: Start voice again is a plain call and says so, because the message may be another by
    /// then. Leaving Voice or the session, or Dan's End, drops it, so it is never offered later or to another call.
    private var stagedHomeBriefing: JarvisHomeBriefingRef?
    /// Tells Home that the call could not use the message it staged, once, so Home reads its briefing again.
    @ObservationIgnored private var homeBriefingRefusal = JarvisHomeBriefingRefusal()
    /// The originating Chat of the call, copied onto every press made in it and kept for a Retry of that call.
    private var callLaunchOrigin: VoiceHeldPress.LaunchOrigin?
    var typedHandoffRevision: Int { typedHandoffInbox.revision }
    /// How long a sent message waits for the relay's receipt before the outcome is called unknown.
    private static let typedReceiptWait: Duration = .seconds(12)

    init(screenshotConnectionLost: Bool = false) {
        self.screenshotConnectionLost = screenshotConnectionLost
        if screenshotConnectionLost {
            connectionPresentationState = connectionPresentationMachine.apply(.connectionDropped)
            voiceState = .reconnecting(attempt: 3)
        }
#if targetEnvironment(simulator)
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--screenshot-voice-fixture"),
           let state = arguments.first(where: { $0.hasPrefix("--screenshot-voice-state=") })?
            .split(separator: "=").last {
            var opensMicrophone = false
            switch state {
            case "listening": voiceState = .listening
            case "thinking": voiceState = .thinking
            case "speaking": voiceState = .speaking
            case "acting":
                voiceState = .thinking
                isRunningTool = true
                isActivelyRunningTool = true
            case "muted":
                voiceState = .listening
                isMuted = true
            case "connecting":
                voiceState = .connecting
            case "opening":
                voiceState = .listening
                opensMicrophone = true
            case "reconnecting":
                voiceState = .reconnecting(attempt: 2)
                connectionPresentationState = connectionPresentationMachine.apply(.connectionDropped)
            case "error": voiceState = .failed
            default: break
            }
            screenshotState = voiceState
            isAudioReady = !opensMicrophone
            sessionStartedAt = Date().addingTimeInterval(-134)
            // The call minimised: its bar stands in the composer's place on Home and Chat.
            isMinimized = arguments.contains("--screenshot-voice-minimized")
            errorMessage = voiceState == .failed
                ? JarvisVoiceLocalization.string(.microphoneUnavailable)
                : nil
#if DEBUG
            let showsPanel = arguments.contains("--screenshot-voice-panel")
            if showsPanel || arguments.contains("--screenshot-voice-captions") {
                isCaptionsEnabled = !arguments.contains("--screenshot-voice-captions-off")
                if arguments.contains("--screenshot-voice-long-captions")
                    || arguments.contains("--screenshot-voice-stream-captions") {
                    captions.receive(.transcriptionCompleted(
                        transcript: "What does the temperature curve look like for today?",
                        itemID: "fixture-1"
                    ))
                    captions.receive(.responseCreated(responseID: "fixture-assistant-1", delegationID: nil))
                    captions.receive(.assistantTranscriptDelta(
                        delta: "It starts just below freezing overnight and warms to six degrees around midday.",
                        responseID: "fixture-assistant-1",
                        eventID: nil
                    ))
                    captions.receive(.transcriptionCompleted(
                        transcript: "Now check whether the wind picks up this evening.",
                        itemID: "fixture-2"
                    ))
                    captions.receive(.responseCreated(responseID: "fixture-assistant-2", delegationID: nil))
                    captions.receive(.assistantTranscriptDelta(
                        delta: "Checking the evening wind outlook now.",
                        responseID: "fixture-assistant-2",
                        eventID: nil
                    ))
                } else {
                    captions.receive(.transcriptionCompleted(
                        transcript: "Can you show me the rainfall chart and then bring up Wednesday's outlook?",
                        itemID: "fixture"
                    ))
                    let responseID = "fixture-assistant"
                    captions.receive(.responseCreated(responseID: responseID, delegationID: nil))
                    captions.receive(.assistantTranscriptDelta(
                        delta: "This is a synthetic conversation for the simulator. The rainfall chart is still in the carousel. "
                        + "Swipe back to compare it with the outlook. The controls stay below the captions in the compact layout. "
                        + "The newest line stays readable while earlier lines fade at the top.",
                        responseID: responseID,
                        eventID: nil
                    ))
                }
                errorMessage = voiceState == .failed ? errorMessage : nil
                visualInputUnavailable = false
            } else if arguments.contains("--screenshot-voice-captions-off") {
                isCaptionsEnabled = false
            }
            screenshotOpensPlus = arguments.contains("--screenshot-voice-plus")
            if let video = arguments.first(where: { $0.hasPrefix("--screenshot-voice-video=") })?
                .split(separator: "=").last {
                switch video {
                case "small": isCameraEnabled = true
                case "expanded":
                    isCameraEnabled = true
                    screenshotVideoExpanded = true
                case "paused":
                    isCameraEnabled = true
                    isCameraInterrupted = true
                case "starting": isCameraStarting = true
                case "refused": cameraPermissionDenied = true
                case "unavailable": cameraUnavailable = true
                default: break
                }
            }
            // The fixture has no camera; the most choices a phone offers, so the layout is checked at its widest.
            if isCameraEnabled { cameraFraming = JarvisStandInPicture.framing }
            if arguments.contains("--screenshot-voice-photo"), let picture = JarvisStandInPicture.jpegData() {
                photoSlot.begin(picture, id: "fixture", sessionID: "fixture")
                photoSlot.delivered("fixture")
            }
#endif
        }
#endif
    }

    #if targetEnvironment(simulator)
    func startActivityScreenshot() async {
        guard sessionClient == nil else { return }
        let arguments = ProcessInfo.processInfo.arguments
        let phase = arguments.contains("--voice-activity-state=speaking") ? VoiceSessionState.speaking : .listening
        let sessionID = UUID()
        liveActivitySessionID = sessionID
        VoiceLiveActivityActions.session = self
        sessionClient = VoiceSessionClient(
            baseURL: URL(string: "https://fixture.example.invalid")!,
            transport: VoiceActivityScreenshotSocket()
        )
        do {
            try await sessionClient?.start(accessToken: "fixture.voice")
            voiceState = phase
            isAudioReady = true
            try liveActivity.start(
                sessionID: sessionID,
                startedAt: Date().addingTimeInterval(-724),
                waveform: (0..<VoiceWaveform.sampleCount).map { Double(($0 * 7) % 13 + 1) / 14 }
            )
            if arguments.contains("--voice-activity-state=muted") {
                try await setMuted(true)
            } else {
                liveActivity.update(state: voiceState, isMuted: false)
            }
        } catch {
            errorMessage = VoiceLiveActivityCopy.updateFailed.text(language: .en)
        }
    }
    #endif

    var skipsAutomaticStart: Bool {
        screenshotConnectionLost
    }

    /// Dan opened Voice from another page (the Voice button, a Voice link, Home): the screen makes its one start.
    func voiceOpened() {
        automaticStart.opened()
        // His start is coming: the app's own reads wait for it from here, before the Chat under the call begins its own.
        if !isSessionActive, !live.isRunning { takeStartPriority() }
    }

    private func takeStartPriority() {
        if startHold == nil { startHold = JarvisStartPriority.live.hold() }
        if callHold == nil { callHold = JarvisStartPriority.liveCall.hold() }
    }

    /// Dan is not waiting for a start or a call here any more, so what waited goes on.
    func releaseStartPriority() {
        startHold?.release()
        startHold = nil
        callHold?.release()
        callHold = nil
    }

    /// Lets the start's hold go once no start is under way: none is reading the setting and no Live call is preparing or
    /// connecting. The call's hold goes once no Live call is running either.
    private func settleStartPriority() {
        guard !startResolver.isResolving, !live.isConnecting else { return }
        startHold?.release()
        startHold = nil
        if !live.isPreparing, !live.isRunning { releaseStartPriority() }
    }

    /// The screen's one automatic start, taken at most once per opening and never while the cover is up.
    func claimAutomaticStart(isCovered: Bool) -> Bool {
        automaticStart.claim(isCovered: isCovered)
    }

    /// A session change (expiry, sign-out, sign-in) left the screen open with no call: it says so and offers Start
    /// voice. Only Dan's tap on it starts a call, and that start reads the server's setting like any other.
    var awaitsStart: Bool {
        automaticStart.isHeld && (voiceState == .idle || voiceState == .ended)
    }

    var showsConnectionRecovery: Bool {
        connectionPresentationState == .lost || connectionPresentationState == .retrying
    }

    /// A tool runs: the state line and the minimised bar say Working, also while Jarvis already speaks.
    var showsWorking: Bool {
        VoiceOrbPresentation.showsWorking(voiceState, isRunningTool: isRunningTool, isAudioReady: isAudioReady,
                                          isMuted: isMuted)
    }

    /// True while real tool work is in flight for an active, unblocked voice state (without Working's minimum-visible
    /// floor), used to show "Previous result" only on windows that pre-dated this work turn.
    var hasActiveToolWork: Bool {
        guard !microphoneDenied, !signInRequired else { return false }
        return VoiceOrbPresentation.showsWorking(voiceState, isRunningTool: isActivelyRunningTool,
                                                 isAudioReady: isAudioReady, isMuted: isMuted)
    }

#if DEBUG && targetEnvironment(simulator)
    /// Simulator UI test only: streams additional deltas onto the same active caption entry so compact live-tail
    /// following is verified through genuine single-entry multiline growth.
    func startFixtureCaptionStreamIfNeeded() {
        guard !startedFixtureCaptionStream,
              ProcessInfo.processInfo.arguments.contains("--screenshot-voice-stream-captions") else { return }
        startedFixtureCaptionStream = true
        let chunks = [
            " Gusts stay light around six metres per second through late afternoon.",
            " Around seven o'clock the breeze turns westerly along the harbour.",
            " Between eight and ten o'clock gusts rise briefly toward eleven metres per second.",
            " Skies stay mostly dry with broken cloud cover and crisp visibility.",
            " Along the coast the breeze feels sharper near exposed piers and bridges.",
            " Inland streets stay noticeably calmer behind the residential blocks.",
            " Humidity remains moderate so frost holds off until the early morning hours.",
            " Cycling back after nine should still be dry with a steady crosswind from the west.",
            " After midnight the wind eases back down as temperatures dip near freezing.",
            " Early tomorrow starts bright and calm before light clouds return around noon.",
            " Latest streamed line stays visible at the bottom.",
        ]
        fixtureCaptionStreamTask = Task { @MainActor [weak self] in
            for (index, chunk) in chunks.enumerated() {
                try? await Task.sleep(for: .milliseconds(90))
                guard !Task.isCancelled, let self else { return }
                self.captions.receive(.assistantTranscriptDelta(
                    delta: chunk,
                    responseID: "fixture-assistant-2",
                    eventID: "fixture-stream-\(index + 1)"
                ))
            }
        }
    }
#endif

    var statusText: String {
        if case .reconnecting = voiceState { return JarvisVoiceLocalization.string(.reconnecting) }
        if voiceState == .failed || microphoneDenied { return JarvisVoiceLocalization.string(.offline) }
        if showsWorking { return JarvisVoiceLocalization.string(.acting) }
        switch voiceState {
        case .idle, .connecting:
            return JarvisVoiceLocalization.string(.connecting)
        case .thinking:
            return JarvisVoiceLocalization.string(.thinking)
        case .listening:
            if isMuted { return JarvisVoiceLocalization.string(.muted) }
            return JarvisVoiceLocalization.string(isAudioReady ? .listening : .connecting)
        case .speaking:
            return JarvisVoiceLocalization.string(.speaking)
        case .reconnecting:
            return JarvisVoiceLocalization.string(.reconnecting)
        case .failed:
            return JarvisVoiceLocalization.string(.offline)
        case .ended:
            return JarvisVoiceLocalization.string(.ended)
        }
    }

    var isSessionActive: Bool {
        switch voiceState {
        case .connecting, .thinking, .listening, .speaking, .reconnecting:
            return true
        case .idle, .ended, .failed:
            return false
        }
    }

    var canUseControls: Bool {
        isSessionActive && !microphoneDenied && !isEnding && screenshotState == nil
    }

    /// The model the call that is starting or running actually resolved to, for the state line. Nil when no call is in
    /// progress, so a refused or failed start never names a model that did not connect.
    var callModelTitle: String? {
        isSessionActive && screenshotState == nil ? callModel.title : nil
    }

    var isPreview: Bool { screenshotState != nil }

    func start(fromCarPlay: Bool = false, resolvingModel: Bool = true, recovering: Bool = false) async {
        await Task { @MainActor in
            await self.performStart(fromCarPlay: fromCarPlay, resolvingModel: resolvingModel, recovering: recovering)
        }.value
    }

    /// `resolvingModel` is false only for a Realtime call that is being brought back (a dropped connection, or a failed
    /// Realtime start): it is the same call, so a setting changed since is not applied to it and no read is needed while
    /// the connection is down. A start that follows the microphone being turned on is a new call and reads the setting.
    /// `recovering` marks CarPlay's Retry, decided before this runs: an End that arrives in between beats it.
    func performStart(fromCarPlay: Bool = false, resolvingModel: Bool = true, recovering: Bool = false) async {
#if targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--ui-test-navigation") {
            guard sessionClient == nil else { return }
            let client = VoiceSessionClient(
                baseURL: URL(string: "https://fixture.example.invalid")!,
                transport: VoiceActivityScreenshotSocket()
            )
            sessionClient = client
            do {
                try await client.start(accessToken: "fixture.voice")
                voiceState = .listening
                isAudioReady = true
            } catch {
                sessionClient = nil
                voiceState = .failed
                errorMessage = Self.message(for: error)
            }
            return
        }
#endif
        if let screenshotState {
            voiceState = screenshotState
            isAudioReady = true
            releaseStartPriority()
            return
        }
        defer { settleStartPriority() }
        guard canBeginStart else { return }
        automaticStart.started()
        if recovering {
            guard !endedByDan else { return }
        } else {
            endedByDan = false
        }
        // A new call reads the saved settings; only a same-call retry carries the earlier ones.
        if resolvingModel { callSettings = nil }
        ownerActions += 1
        closeUnconfirmed = false
        // A Voice start reads the voice model from the server once, here, at the moment of the call: Realtime 2.1
        // by default, Live 1.2 only when it is chosen and available. The Watch and CarPlay have no Live path, so they
        // always start Realtime. A call that is running is never moved by a change to the setting, and a refusal, a
        // failed read or an unsaved change starts no call at all: nothing falls back to the other voice or an old value.
        startRefused = false
        refusedStartDroppedHomeMessage = false
        if !fromCarPlay && resolvingModel {
            takeStartPriority()
            let route = await startResolver.resolve(read: {
                try await self.beforeVoiceRead?()
                return try await Self.readVoiceSettings()
            })
            // nil: another tap is already waiting for the answer, or End came first. The answer belongs to no start.
            guard let route, canBeginStart else { return }
            switch route {
            case .refused(let reason):
                refuseStart(reason)
                return
            case .live:
                // The app was left while the setting was being read: a Live call never opens behind another app.
                guard UIApplication.shared.applicationState != .background else { return }
                startLive()
                return
            case .realtime:
                break
            }
        }
        callModel = .realtime
        liveTracking = false
        liveBackgroundObserver = nil
        liveUsageOffer.withdraw()
        startedFromCarPlay = fromCarPlay
        sessionHandoffEpoch = typedHandoffInbox.currentEpoch
        // A new call starts unmuted with no earlier captions or media. A Retry (`resolvingModel` false) brings back the
        // same call, so it keeps Dan's mute, a camera still running, the captions and what he sent.
        if resolvingModel {
            isMuted = false
            sentMedia = []
            captions = VoiceCaptions()
            callScreenShare = VoiceCallScreenShare()
        }
        callLaunchOrigin = VoiceHeldPress.LaunchOrigin.forConnection(
            isRetry: !resolvingModel, fromCarPlay: fromCarPlay, epoch: typedHandoffInbox.currentEpoch,
            staged: stagedLaunchOrigin, call: callLaunchOrigin
        )
        stagedLaunchOrigin = nil
        stagedHomeBriefing = nil
        JarvisWatchBridge.shared.stopDictation()
        sessionGeneration += 1
        let generation = sessionGeneration
        isStarting = true
        defer {
            if sessionGeneration == generation { isStarting = false }
        }
        liveActivitySessionID = UUID()
        VoiceLiveActivityActions.session = self
        sessionStartedAt = Date()
        errorMessage = nil
        stoppedWhileMinimized = false
        visualInputUnavailable = false
        microphoneDenied = false
        signInRequired = false
        voiceState = .connecting
        do {
            let tokenStore = try KeychainTokenStore()
            guard let token = try await tokenStore.read() else {
                throw JarvisClientError.signInRequired
            }
            guard sessionGeneration == generation else { return }
            try Task.checkCancellation()
            let httpClient = try JarvisComposition.makeClient(
                accessTokenProvider: MissingVoiceAccessTokenProvider()
            )
            let microphoneAllowed = await VoiceAudioEngine.requestMicrophonePermission()
            guard sessionGeneration == generation else { return }
            try Task.checkCancellation()
            guard microphoneAllowed else {
                microphoneDenied = true
                refreshMicrophonePermissionState()
                voiceState = .failed
                markRetryFailedIfNeeded()
                releaseFailedCall()
                return
            }
            guard sessionGeneration == generation else { return }
            let baseURL = try JarvisComposition.apiBaseURL()
            self.httpClient = httpClient
            sessionReportsSpeech = false
            relayThinking = false
            self.audio = VoiceAudioEngine()
            let audio = self.audio
            let client = VoiceSessionClient(
                baseURL: baseURL,
                transport: URLSessionWebSocketTransport(),
                callSettings: callSettings,
                startsMuted: isMuted,
                cameraOn: isCameraEnabled,
                onMessage: { [weak self] message in
                    // Deliver buffers and their completion to the player in socket order.
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.sessionGeneration == generation else { return }
                        self.receive(message)
                    }
                },
                onStateChange: { [weak self] state in
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.sessionGeneration == generation else { return }
                        self.receiveSessionState(state)
                    }
                },
                onWorkChange: { [weak self] control in
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.sessionGeneration == generation else { return }
                        self.work = control
                    }
                }
            )
            audio.setPlaybackFinishedHandler(activityChanged: { [weak self] in
                Task { @MainActor in
                    guard let self, self.sessionGeneration == generation else { return }
                    self.updateSpeechPresentation()
                }
            }) { [weak self] responseID, audible in
                Task { @MainActor in
                    guard let self, self.sessionGeneration == generation else { return }
                    try? await client.playbackCompleted(responseID: responseID, audible: audible)
                }
            }
            sessionClient = client
            try await client.start(accessToken: token)
            guard sessionGeneration == generation else { return }
            try Task.checkCancellation()
            startScreenShareMonitoring()
        } catch {
            guard sessionGeneration == generation else { return }
            isEnding = true
            defer { isEnding = false }
            sessionGeneration += 1
            isStarting = false
            errorMessage = Self.message(for: error)
            if let clientError = error as? JarvisClientError,
               case .signInRequired = clientError {
                signInRequired = true
            }
            voiceState = .failed
            markRetryFailedIfNeeded()
            let failedClient = sessionClient
            releaseFailedCall()
            await liveActivity.end()
            if let failedClient { try? await failedClient.end() }
        }
    }

    /// Nothing is in the way of a new call: none is starting, ending, running or waiting for Chat to take over. The tap's
    /// own wait for the setting is not counted here (`startResolver` stops a second tap), so the check can be repeated
    /// after that wait: a CarPlay call may have started meanwhile.
    private var canBeginStart: Bool {
        !isStarting && !isEnding && !returnToChatRequested && sessionClient == nil && !live.isPreparing && !live.isRunning
    }

    /// This device's voice setting, read fresh from the server for the call that is about to start. A read that does not
    /// answer is a refusal to start, never a guess; the server is the only authority (see `VoiceStartResolver`).
    private static func readVoiceSettings() async throws -> JarvisVoiceSettings {
        let http = try JarvisComposition.makeClient(accessTokenProvider: MissingVoiceAccessTokenProvider())
        return try await JarvisOwnerControlsClient(client: http).voiceSettings(fresh: true)
    }

    /// No call starts: the screen says why, offers Start voice again (which reads the setting again), and no provider is
    /// opened and no microphone is taken. Dan chooses the other voice in Settings or tries again. The Chat that opened
    /// Voice stays staged for that retry; a camera chosen for the call does not, because sharing is only ever chosen for
    /// the call that starts, and neither does a Home message: the retry reads the setting afresh, can come much later, and
    /// is a plain call that says so (`retryStartsWithoutHomeMessage`).
    private func refuseStart(_ reason: VoiceStartRefusal) {
        callModel = .realtime
        liveTracking = false
        startRefused = true
        refusedStartDroppedHomeMessage = stagedHomeBriefing != nil
        stagedHomeBriefing = nil
        startsWithCamera = false
        errorMessage = switch reason {
        case .liveUnavailable: VoiceModelCopy.startLiveUnavailable
        case .settingsUnreadable: VoiceModelCopy.startSettingsUnreadable
        case .changeNotSaved: VoiceModelCopy.startChangeNotSaved
        }
        microphoneDenied = false
        signInRequired = false
        isAudioReady = false
        liveActivitySessionID = nil
        voiceState = .failed
    }

    /// Starts Dan's call on Live 1.2. It runs under this same Voice screen, state, controls and End as a Realtime call:
    /// the Live call connects and this model mirrors what the screen shows (`syncLive`). Camera is the one source Chat's
    /// Video asks for before the call; the host takes it with the offer, so it cannot be added once the call runs.
    private func startLive() {
        callModel = .live
        startedFromCarPlay = false
        sessionHandoffEpoch = typedHandoffInbox.currentEpoch
        callLaunchOrigin = stagedLaunchOrigin.flatMap { $0.epoch == typedHandoffInbox.currentEpoch ? $0 : nil }
        stagedLaunchOrigin = nil
        // The Home message is Dan's for this one start: a failed start does not keep it for the next one.
        let homeBriefing = stagedHomeBriefing
        stagedHomeBriefing = nil
        JarvisWatchBridge.shared.stopDictation()
        sessionGeneration += 1
        liveActivitySessionID = UUID()
        liveActivityStarted = false
        VoiceLiveActivityActions.session = self
        sessionStartedAt = Date()
        errorMessage = nil
        stoppedWhileMinimized = false
        visualInputUnavailable = false
        microphoneDenied = false
        signInRequired = false
        isAudioReady = false
        isMuted = false
        liveWasHeard = false
        sentMedia = []
        captions = VoiceCaptions()
        connectionPresentationState = connectionPresentationMachine.apply(.connected)
        voiceState = .connecting
        let source: LiveShareSource? = startsWithCamera ? .camera : nil
        startsWithCamera = false
        live.onChange = { [weak self] in self?.syncLive() }
        liveTracking = true
        liveUsageOffer.withdraw()
        let notifications = NotificationCenter.default
        liveBackgroundObserver = notifications.publisher(for: UIApplication.didEnterBackgroundNotification)
            .merge(with: notifications.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification))
            .sink { [weak self] notification in
                let locked = notification.name == UIApplication.protectedDataWillBecomeUnavailableNotification
                Task { @MainActor in
                    if locked { self?.live.phoneLocked() } else { await self?.liveAppLeft() }
                }
            }
        live.start(origin: callLaunchOrigin, sharing: source, homeBriefing: homeBriefing)
    }

    /// Dan left the app (another app, the Home Screen, the lock screen). A live call goes on with its audio, under the
    /// same session, with Mute and End on its Live Activity; its camera stops. A call that is still starting ends as
    /// Dan's End (`VoiceLiveLeaveAction`). A Realtime call is not touched.
    private func liveAppLeft() async {
        switch VoiceLiveLeaveAction.decide(
            followsCall: callModel == .live && liveTracking, isLive: live.isLive,
            isStarting: live.isPreparing || live.isRunning
        ) {
        case .nothing: return
        case .keepAudio:
            live.appLeft()
            return
        case .end: break
        }
        var backgroundTask: UIBackgroundTaskIdentifier = .invalid
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "End Live call") {
            if backgroundTask != .invalid {
                UIApplication.shared.endBackgroundTask(backgroundTask)
                backgroundTask = .invalid
            }
        }
        defer {
            if backgroundTask != .invalid {
                UIApplication.shared.endBackgroundTask(backgroundTask)
            }
        }
        await end(returnToChat: true)
    }

    /// What the Voice screen shows for the Live call, written only where it moved. A call that ended or fell back is
    /// a failure here, whatever the reason: Live never moves to Realtime by itself, so the screen says what happened
    /// and Dan starts again or chooses the other voice in Settings. Dan's own End stops this mirror first (`endLive`).
    private func syncLive() {
        guard liveTracking, !isSyncingLive else { return }
        isSyncingLive = true
        defer {
            isSyncingLive = false
            settleStartPriority()
        }
        if captions != live.captions { captions = live.captions }
        // A message lost mid-call leaves the call open, so Home hears of it here, not only when a start is refused.
        homeBriefingRefusal.report(
            lost: live.refusedHomeBriefing || (live.isRunning && live.briefingNotice != nil))
        let next: VoiceSessionState
        if live.hasEnded {
            next = .failed
        } else if live.isPreparing {
            next = .connecting
        } else {
            switch live.phase {
            case .connecting: next = .connecting
            // A phone call, Siri or another app's recording holds the microphone, or the connection dropped: not
            // listening.
            case .live:
                next = live.isInterrupted || live.isTransportDown ? .reconnecting(attempt: 0) : .listening
            case .degraded: next = .reconnecting(attempt: 0)
            // A start that failed before the call opened has a failure and no call; an old ended call the next start
            // still holds has neither, and is not the new one.
            case .idle, .ended, .fellBack:
                guard live.failure != nil else { return }
                next = .failed
            }
        }
        if next == .failed {
            failLive()
            return
        }
        // Ready only once the microphone can be heard; until then the screen says it is opening it.
        let ready = live.canSendAudio
        let changed = voiceState != next || isMuted != live.isMuted || isAudioReady != ready
        if voiceState != next { voiceState = next }
        if isAudioReady != ready { isAudioReady = ready }
        if ready { liveWasHeard = true }
        if isMuted != live.isMuted { isMuted = live.isMuted }
        // Working, as for a Realtime tool. A reconnect has cleared it above and it returns with the call.
        if next == .listening {
            var activity = toolActivity
            activity.runs(live.runningWork, at: Date())
            if activity != toolActivity {
                toolActivity = activity
                refreshToolActivity()
            }
        }
        if live.isTypingAvailable, !typedOffered { typedOffered = true }
        // The call's own draft is the one that is sent and handed to Chat; Voice follows it while the call is up.
        if live.isLive, typedDraft.text != live.draft {
            liveSuppress = true
            typedDraft.replace(with: live.draft)
            liveSuppress = false
        }
        guard live.isLive, let sessionID = liveActivitySessionID else { return }
        // The Live Activity says Listening only when Voice does.
        let shownState: VoiceSessionState = next == .listening && !ready ? .connecting : next
        if !liveActivityStarted {
            liveActivityStarted = true
            try? liveActivity.start(sessionID: sessionID)
            liveActivity.update(state: shownState, isMuted: isMuted)
        } else if changed {
            liveActivity.update(state: shownState, isMuted: isMuted)
        }
    }

    private func failLive() {
        let failure = live.failure
        liveBackgroundObserver = nil
        if live.hasEnded, !live.refusedHomeBriefing { liveUsageOffer.callEnded(isFault: failure != nil) }
        var message = LiveVoiceCopy.message(failure ?? .ended)
        if live.movedUnsentWords { message += " " + LiveVoiceCopy.inChat }
        if live.movedUnconfirmedPresses { message += " " + LiveVoiceCopy.unconfirmedInChat }
        if voiceState != .failed { voiceState = .failed }
        if isAudioReady { isAudioReady = false }
        if isMuted { isMuted = false }
        let microphoneOff = failure == .microphoneOff
        let shown: String? = microphoneOff ? nil : message
        if errorMessage != shown { errorMessage = shown }
        if microphoneDenied != microphoneOff { microphoneDenied = microphoneOff }
        if microphoneOff { refreshMicrophonePermissionState() }
        let signedOut = failure == .signInRequired
        if signInRequired != signedOut { signInRequired = signedOut }
        // What was typed went to Chat with the call (or was refused with the signed-in session), or waits in a dropped call
        // until a retry or Dan's End: it never stays here.
        if typedOffered || !typedDraft.text.isEmpty {
            liveSuppress = true
            typedDraft = ComposerDraft()
            liveSuppress = false
            typedOffered = false
            callLaunchOrigin = nil
        }
        guard liveActivitySessionID != nil else { return }
        liveActivityStarted = false
        liveActivitySessionID = nil
        let activity = liveActivity
        Task { await activity.end() }
    }

    /// Dan's End on a Live call. The call hears it first and then reports itself ended; that report is not a failure, so
    /// the mirror stops following before it is made. What he had typed and not sent goes to Chat with the call.
    private func endLive(returnToChat: Bool, byDan: Bool) async {
        isEnding = true
        defer { isEnding = false }
        sessionGeneration += 1
        isMinimized = false
        liveTracking = false
        liveBackgroundObserver = nil
        live.end(byDan: byDan)
        settleStartPriority()
        liveUsageOffer.ownerEnded(returnToChat: returnToChat)
        liveSuppress = true
        typedDraft = ComposerDraft()
        liveSuppress = false
        typedOffered = false
        callLaunchOrigin = nil
        stoppedWhileMinimized = false
        sessionStartedAt = nil
        returnToChatRequested = returnToChat
        liveActivityStarted = false
        liveActivitySessionID = nil
        isAudioReady = false
        isMuted = false
        errorMessage = nil
        microphoneDenied = false
        signInRequired = false
        captions = VoiceCaptions()
        connectionPresentationState = connectionPresentationMachine.apply(.ended)
        voiceState = returnToChat ? .ended : .idle
        await liveActivity.end()
    }

    /// CarPlay's Retry, which is Dan's own tap. Only a request of his starts anything: coming back to the app, unlocking
    /// and leaving Control Center never call this with `requestedByDan: true`, so a failed or denied start waits for
    /// his Start voice again (the screen's own action, which reads the saved setting). Here, a start that needed the
    /// microphone reads the saved setting like a new start, so a Live call stays Live and a changed choice applies; a
    /// failed Realtime start is brought back as the same Realtime call. A failed Live call, a refused start, a start
    /// that is still being read, and a call that was ended are not started (`VoiceRecovery`); the tap clears the End.
    func retryIfNeeded(requestedByDan: Bool) async {
        if requestedByDan { endedByDan = false }
        let recovery = VoiceRecovery.decide(VoiceRecovery.Situation(
            showsFailure: voiceState == .failed,
            microphoneDenied: microphoneDenied,
            callIsLive: callModel == .live,
            startRefused: startRefused,
            connectionLost: connectionPresentationState == .lost,
            startedFromCarPlay: startedFromCarPlay,
            wasEnded: endedByDan,
            isResolving: startResolver.isResolving,
            isBusy: isStarting || isEnding || returnToChatRequested,
            requestedByDan: requestedByDan
        ))
        switch recovery {
        case .none: return
        case .startSavedModel: await start(fromCarPlay: false, resolvingModel: true, recovering: true)
        case .restartRealtime: await start(fromCarPlay: startedFromCarPlay, resolvingModel: false, recovering: true)
        }
    }

    func retryNow() async {
        guard connectionPresentationState == .lost, !isStarting, !isEnding else { return }
        connectionPresentationState = connectionPresentationMachine.apply(.retryRequested)
        sessionGeneration += 1
        let retryGeneration = sessionGeneration
        isStarting = true
        defer {
            if sessionGeneration == retryGeneration { isStarting = false }
        }
        let interruptedClient = sessionClient
        sessionClient = nil
        liveActivitySessionID = nil
        work = VoiceWorkControl()
        typedConnectionLost()
        stopAudio()
        await liveActivity.end()
        if let interruptedClient { try? await interruptedClient.end() }
        guard sessionGeneration == retryGeneration,
              connectionPresentationState == .retrying else { return }
        isStarting = false
        await start(fromCarPlay: startedFromCarPlay, resolvingModel: false)
    }

    func openSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    func refreshCameraPermissionState() {
        if cameraPermissionDenied && VoiceCameraCapture.isAuthorized {
            cameraPermissionDenied = false
        }
    }

    /// Reads, never asks: the first system prompt belongs to a start Dan made. A failure that came from the microphone
    /// offers Open Settings while this is true and Start voice again once it is not.
    func refreshMicrophonePermissionState() {
        let off = AVAudioApplication.shared.recordPermission == .denied
        if microphoneAccessOff != off { microphoneAccessOff = off }
    }

    /// What the Voice screen offers under a failure (`VoiceFailureAction`).
    var failureAction: VoiceFailureAction {
        VoiceFailureAction.decide(
            microphoneFailed: microphoneDenied, microphoneAccessOff: microphoneAccessOff, signInRequired: signInRequired)
    }

    /// The failure's Start voice again opens a plain call, without the Home message Dan opened Voice for: the host refused
    /// that message, or the start was refused with it staged and dropped it. The screen says so on the button, so no other
    /// start (a Realtime call, CarPlay, a fresh tap, any other failure) implies it carries a message.
    var retryStartsWithoutHomeMessage: Bool {
        voiceState == .failed && ((callModel == .live && live.refusedHomeBriefing) || refusedStartDroppedHomeMessage)
    }

    func toggleSpeaker() {
        guard isAudioReady, canUseControls else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.overrideOutputAudioPort(Self.usesSpeaker ? .none : .speaker)
            if errorMessage == JarvisVoiceLocalization.string(.outputUnavailable) { errorMessage = nil }
        } catch {
            errorMessage = JarvisVoiceLocalization.string(.outputUnavailable)
        }
        isOnSpeaker = Self.usesSpeaker
    }

    private static var usesSpeaker: Bool {
        AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .builtInSpeaker }
    }

    func toggleMute() async {
        try? await setMuted(!isMuted)
    }

    func speakAppleMaps(_ result: AppleMapsResult) async -> Bool {
        guard isAudioReady, canSendAudio, voiceState != .speaking else { return false }
        return await mapSpeech.speak(result)
    }

    private func setMuted(_ nextValue: Bool) async throws {
        if callModel == .live {
            guard canUseControls, live.isLive, nextValue != live.isMuted else { return }
            live.toggleMute()
            return
        }
        guard let sessionClient, canUseControls else { return }
        guard nextValue != isMuted else { return }
        let generation = sessionGeneration
        isMuted = nextValue
        liveActivity.update(state: voiceState, isMuted: isMuted)
        do {
            try await sessionClient.setMuted(nextValue)
        } catch {
            guard generation == sessionGeneration else { return }
            errorMessage = Self.message(for: error)
            throw error
        }
    }

    func performLiveActivityCommand(_ command: VoiceLiveActivityCommand) async throws {
        guard liveActivitySessionID != nil else {
            throw VoiceLiveActivityError.unavailable
        }
        switch command {
        case .setMuted(let muted):
            guard canUseControls else { throw VoiceLiveActivityError.unavailable }
            try await setMuted(muted)
        case .end: await end()
        }
    }

    func toggleCaptions() {
        isCaptionsEnabled.toggle()
    }

    /// What the orb should follow this frame. Fixtures return nil so they keep the orb's own gentle voice.
    func orbAudioLevel() -> Double? {
        guard screenshotState == nil else { return nil }
        return VoiceOrbPresentation.audioLevel(
            for: voiceState, isMuted: isMuted, playback: audio.playbackLevel, capture: audio.captureLevel
        )
    }

    var orbState: JarvisFilamentOrbState {
        // Until the microphone is open the orb is still connecting.
        let shown: VoiceSessionState = voiceState == .listening && !isAudioReady ? .connecting : voiceState
        return VoiceOrbPresentation.orbState(
            for: shown, isRunningTool: isRunningTool, isBlocked: microphoneDenied, isHidden: isMinimized
        )
    }

    /// The controls under the captions look and act live only once the session listens, thinks or speaks.
    var controlsLookLive: Bool {
        guard !microphoneDenied, !signInRequired, !isEnding,
              isAudioReady || (callModel == .live && liveWasHeard) else { return false }
        switch voiceState {
        case .listening, .thinking, .speaking: return true
        case .idle, .connecting, .reconnecting, .failed, .ended: return false
        }
    }

    var canEnd: Bool { !isEnding }

    func minimize() {
        // He is looking at something else, so its reads go on while a start finishes behind it.
        releaseStartPriority()
        guard isSessionActive else { return }
        isMinimized = true
    }

    func restore() {
        isMinimized = false
        stoppedWhileMinimized = false
    }

    /// The owner saw the notice of a call that stopped while minimised.
    func acknowledgeStop() {
        stoppedWhileMinimized = false
    }

    /// Dan closed that notice: it and the same call's usage check stay closed everywhere. Nothing starts.
    func closeStoppedNotice() {
        acknowledgeStop()
        liveUsageOffer.dismiss()
    }

    /// The notice for a call that stopped while minimised: why, when known.
    var stoppedNotice: String {
        let stopped = JarvisVoiceLocalization.string(.voiceStopped)
        guard voiceState == .failed, let errorMessage, !errorMessage.isEmpty else { return stopped }
        return "\(stopped). \(errorMessage)"
    }

    func consumeReturnToChatRequest() -> Bool {
        guard returnToChatRequested else { return false }
        returnToChatRequested = false
        return true
    }

    /// A new session (sign-in, sign-out, an expired session): any call is over, and so is what the last session left on
    /// the screen: a failed end, a refused start, "sign in required", a microphone notice. The screen rests at idle with
    /// nothing wrong and offers Start voice (`awaitsStart`); only Dan's tap starts the next call, with a fresh read of
    /// the server's setting. Nothing here starts a call.
    func resetForNewSession() async {
        await closeCall(returnToChat: false, byDan: false)
        guard !isEnding, !isStarting, sessionClient == nil, !live.isPreparing, !live.isRunning else { return }
        errorMessage = closeUnconfirmed ? JarvisVoiceLocalization.string(.accessEndedUnconfirmed) : nil
        microphoneDenied = false
        signInRequired = false
        startRefused = false
        refusedStartDroppedHomeMessage = false
        voiceState = .idle
        refreshMicrophonePermissionState()
    }

    func end(returnToChat: Bool = true) async {
        ownerActions += 1
        closeUnconfirmed = false
        await closeCall(returnToChat: returnToChat, byDan: true)
    }

    /// `end` without dismissing the unconfirmed-close notice, for a new session's reset (`byDan` false).
    private func closeCall(returnToChat: Bool, byDan: Bool) async {
        guard !isEnding else { return }
        endedByDan = true
        // A start still waiting for the setting is over: its answer, when it comes, belongs to no call.
        startResolver.cancel()
        settleStartPriority()
        // Dan's End (or cancel) leaves with nothing staged: a start that was waiting takes no Home message.
        stagedHomeBriefing = nil
        callSettings = nil
        if callModel == .live {
            await endLive(returnToChat: returnToChat, byDan: byDan)
            return
        }
        isEnding = true
        defer { isEnding = false }
        var backgroundTask: UIBackgroundTaskIdentifier = .invalid
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "End voice session") {
            if backgroundTask != .invalid {
                UIApplication.shared.endBackgroundTask(backgroundTask)
                backgroundTask = .invalid
            }
        }
        defer {
            if backgroundTask != .invalid {
                UIApplication.shared.endBackgroundTask(backgroundTask)
            }
        }
        sessionGeneration += 1
        isStarting = false
        let endingClient = sessionClient
        isMinimized = false
        resetTypedInput()
        stoppedWhileMinimized = false
        sessionStartedAt = nil
        releaseCapture(ownScreenShareOnly: endingClient == nil)
        do {
            try await VoiceCallEnd.end(endingClient)
        } catch {
            await tearDownFailedEnd(error)
            return
        }
        // Dan is leaving: nothing of a refused or failed start, or of an End that failed before, stays on the screen.
        errorMessage = nil
        microphoneDenied = false
        signInRequired = false
        startRefused = false
        refusedStartDroppedHomeMessage = false
        returnToChatRequested = returnToChat
        liveActivitySessionID = nil
        connectionPresentationState = connectionPresentationMachine.apply(.ended)
        sessionClient = nil
        voiceState = returnToChat ? .ended : .idle
        httpClient = nil
        captions = VoiceCaptions()
        await liveActivity.end()
        sessionClient = nil
        voiceSessionID = nil
        activeResponseID = nil
        voiceState = returnToChat ? .ended : .idle
        isMuted = false
    }

    /// Stops everything that listens, watches or plays for a Realtime call. The caller owns the connection.
    /// `ownScreenShareOnly` is for an End with no connection left: it stops only the broadcast that call watched.
    private func releaseCapture(ownScreenShareOnly: Bool = false) {
        if ownScreenShareOnly { stopCallScreenShare() } else { requestStopScreenSharing() }
        stopScreenShareMonitoring()
        stopAudio()
        releaseCamera()
        visualInputUnavailable = false
        updateLiveStream()
        closePhoto()
        sentMedia = []
    }

    /// A failed call holds nothing afterwards: no camera, audio or screen broadcast of its own and no connection state,
    /// and what was typed goes to Chat. Captions and sent pictures stay for a Retry of the same call.
    private func releaseFailedCall() {
        stopCallScreenShare()
        stopScreenShareMonitoring()
        releaseCamera()
        sessionClient = nil
        httpClient = nil
        voiceSessionID = nil
        activeResponseID = nil
        liveActivitySessionID = nil
        updateLiveStream()
        closePhoto()
        stopAudio()
        resetTypedInput()
    }

    private func stopCallScreenShare() {
        if let id = callScreenShare.takeBroadcastToStop(running: screenShareBridge.shareID) {
            stoppedScreenID = id
            screenShareBridge.requestStop()
        }
        setScreenShare(nil)
    }

    private func releaseCamera() {
        cameraSwitchFailed = false
        cameraBackgroundObserver = nil
        camera?.stop()
        camera = nil
        isCameraEnabled = false
        isCameraStarting = false
        isCameraInterrupted = false
        isTorchOn = false
        cameraUnavailable = false
    }

    /// Account access ended (expired, revoked, signed out, or a request was refused), so the call stops now and not at
    /// the next sign-in. Capture stops before anything is awaited, a pending start is dropped and the server is asked
    /// once to close. Nothing is started, and running it again does nothing.
    func stopForLostAccess() {
        automaticStart.sessionChanged()
        let startPending = startResolver.cancel() || isStarting
        let endingClient = sessionClient
        let liveOpened = live.isRunning
        // Live's closing receipt is not observable here, and a Retry has already let go of the call it is replacing.
        let closeUnobservable = liveOpened || connectionPresentationState == .retrying
        // Stops following Live first, so its own end is not shown as a failed call.
        liveTracking = false
        liveBackgroundObserver = nil
        // Leaving Live forgets a refused Home message; a retry still on screen is a plain call and keeps saying so.
        if retryStartsWithoutHomeMessage { refusedStartDroppedHomeMessage = true }
        // A dropped start takes its Home message with it.
        stagedHomeBriefing = nil
        callSettings = nil
        live.leave()
        releaseStartPriority()
        guard startPending || endingClient != nil || liveOpened || isSessionActive || isMinimized else { return }
        sessionGeneration += 1
        isStarting = false
        // Live hands its own draft to Chat, so the mirror of it is not handed over a second time.
        if callModel == .live { typedDraft = ComposerDraft() }
        resetTypedInput()
        releaseCapture()
        sessionClient = nil
        httpClient = nil
        voiceSessionID = nil
        activeResponseID = nil
        liveActivityStarted = false
        liveActivitySessionID = nil
        sessionStartedAt = nil
        captions = VoiceCaptions()
        isMuted = false
        errorMessage = nil
        connectionPresentationState = connectionPresentationMachine.apply(.ended)
        voiceState = .idle

        let activity = liveActivity
        Task { await activity.end() }
        let lease = JarvisBackgroundTaskLease()
        lease.install(UIApplication.shared.beginBackgroundTask(withName: "End voice session") { [lease] in
            _ = lease.end(synchronous: true)
        })
        let actions = ownerActions
        Task {
            defer { _ = lease.end(synchronous: true) }
            var confirmed = !closeUnobservable
            do { try await VoiceCallEnd.end(endingClient) } catch { confirmed = false }
            guard !confirmed, ownerActions == actions else { return }
            closeUnconfirmed = true
            errorMessage = JarvisVoiceLocalization.string(.accessEndedUnconfirmed)
        }
    }

    private func tearDownFailedEnd(_ error: any Error) async {
        errorMessage = Self.message(for: error)
        sessionGeneration += 1
        returnToChatRequested = false
        liveActivitySessionID = nil
        if VoiceLiveActivityActions.session === self {
            VoiceLiveActivityActions.session = nil
        }
        sessionClient = nil
        voiceSessionID = nil
        activeResponseID = nil
        voiceState = .failed
        httpClient = nil
        isMuted = false
        resetTypedInput()
        await liveActivity.end()
    }

    func startCamera() async {
        // A Live call captures and sends its own video; a second camera here would compete with it and reach nobody.
        if callModel == .live {
            startLiveShare(.camera)
            return
        }
        guard canUseControls, !visualInputUnavailable, !isCameraEnabled, !isCameraStarting else { return }
        let generation = sessionGeneration
        isCameraStarting = true
        cameraUnavailable = false
        defer { isCameraStarting = false }
        let cameraAllowed = await VoiceCameraCapture.requestAccess()
        guard sessionGeneration == generation, canUseControls else { return }
        guard cameraAllowed else {
            cameraPermissionDenied = true
            return
        }
        cameraPermissionDenied = false
        let capture = VoiceCameraCapture()
        do {
            try capture.start()
            camera = capture
            cameraPosition = capture.position
            isTorchOn = false
            isCameraInterrupted = false
            capture.onInterruption = { [weak self] interrupted in
                Task { @MainActor in self?.isCameraInterrupted = interrupted }
            }
            isCameraEnabled = true
            // The camera can take the zoom again by itself, after a failed configuration or an interruption.
            cameraFramingObserver = NotificationCenter.default
                .publisher(for: VoiceCameraCapture.framingDidChange, object: capture)
                .sink { [weak self] _ in MainActor.assumeIsolated { self?.cameraFraming = self?.camera?.framing } }
            cameraBackgroundObserver = NotificationCenter.default
                .publisher(for: UIApplication.didEnterBackgroundNotification)
                .sink { [weak self] _ in
                    // The camera never runs behind the lock screen or another app.
                    Task { @MainActor in
                        guard let self, self.isCameraEnabled else { return }
                        await self.stopCamera()
                    }
                }
            updateLiveStream()
            if let sessionClient { try await sessionClient.setCameraState(on: true) }
        } catch {
            guard sessionGeneration == generation else { return }
            capture.stop()
            failCamera()
        }
    }

    /// The camera can send nothing, or must not: it is turned off before Voice says it is unavailable.
    private func failCamera() {
        releaseCamera()
        updateLiveStream()
        cameraUnavailable = true
        let client = sessionClient
        Task { try? await client?.setCameraState(on: false) }
    }

    /// The chosen zoom while the Realtime camera keeps refusing it, which holds its video.
    var stalledCameraZoom: Double? { callModel != .live && isCameraEnabled ? cameraFraming?.stalled : nil }

    /// What needs saying about the Realtime camera while it is on.
    var cameraNotice: String? {
        guard callModel != .live, isCameraEnabled else { return nil }
        if let zoom = cameraFraming?.unavailable {
            return JarvisVoiceLocalization.string(.cameraZoomUnavailable, zoom: zoom)
        }
        if let zoom = stalledCameraZoom {
            return JarvisVoiceLocalization.string(.cameraZoomStalled, zoom: zoom)
        }
        guard cameraSwitchFailed else { return nil }
        return JarvisVoiceLocalization.string(
            cameraPosition == .back ? .cameraSwitchFailedBack : .cameraSwitchFailedFront)
    }

    /// Closes the "cannot use the camera" or "unavailable" message; voice carries on without video.
    func dismissCameraProblem() {
        cameraPermissionDenied = false
        cameraUnavailable = false
    }

    func switchCamera() {
        guard let camera, isCameraEnabled else { return }
        let target: AVCaptureDevice.Position = camera.position == .back ? .front : .back
        guard VoiceCameraCapture.hasCamera(position: target) else { return }
        do {
            try camera.select(position: target)
            cameraSwitchFailed = false
            cameraPosition = camera.position
            cameraFraming = camera.framing
            isTorchOn = false
        } catch {
            // The old camera stays on, with its picture and Stop, unless it could not be put back either.
            guard camera.hasInput else { return failCamera() }
            cameraSwitchFailed = true
            cameraFraming = camera.framing
            isTorchOn = camera.isTorchLit
        }
    }

    /// The zoom choices of the video being shared, in either kind of call.
    var videoFraming: CameraFraming? { callModel == .live ? live.cameraFraming : cameraFraming }

    /// Changes what both the preview and Jarvis see, in the running call.
    func setVideoZoom(_ choice: CameraZoomChoice) {
        if callModel == .live {
            live.setCameraZoom(choice)
        } else if let camera {
            camera.setZoom(choice)
            cameraFraming = camera.framing
        }
    }

    func pinchVideo(scale: CGFloat, began: Bool) {
        if began { videoZoomOrigin = videoFraming?.chosen ?? 1 }
        setVideoZoom(.pinch(videoZoomOrigin * Double(scale)))
    }

    /// Focuses the Realtime camera at a point in its own space; a Live call's preview focuses its own.
    func focusVideo(atDevicePoint point: CGPoint) -> Bool {
        callModel != .live && camera?.focus(atDevicePoint: point) == true
    }

    /// After the camera screen shared this camera: it may have switched zoom or side, which turns the light off.
    func refreshCameraPosition() {
        guard let camera else { return }
        // A switch there that left no camera at all turns video off here.
        guard camera.hasInput else { return failCamera() }
        cameraSwitchFailed = false
        cameraPosition = camera.position
        cameraFraming = camera.framing
        isTorchOn = camera.isTorchLit
    }

    var canSwitchCamera: Bool {
        guard isCameraEnabled else { return false }
        // Only a simulator fixture shows video without a capture.
        guard let camera else { return true }
        return VoiceCameraCapture.hasCamera(position: camera.position == .back ? .front : .back)
    }

    var hasTorch: Bool { isCameraEnabled && cameraPosition == .back && (camera?.hasTorch ?? true) }

    func toggleTorch() {
        guard hasTorch, let camera else { return }
        isTorchOn.toggle()
        camera.setTorch(isTorchOn)
    }

    func stopCamera() async {
        let generation = sessionGeneration
        cameraSwitchFailed = false
        cameraBackgroundObserver = nil
        camera?.stop()
        camera = nil
        isCameraEnabled = false
        isCameraStarting = false
        isCameraInterrupted = false
        isTorchOn = false
        updateLiveStream()
        if let sessionClient {
            do {
                try await sessionClient.setCameraState(on: false)
            } catch {
                guard sessionGeneration == generation else { return }
                errorMessage = Self.message(for: error)
            }
        }
    }

    /// Sends a picture from the camera screen to Jarvis at once; `JarvisPhotoEncoder` brings it down to the size the
    /// upload accepts. The voice relay may refuse it (`not_supported`), which `disableVisualInput` reports.
    func attachPhoto(_ jpeg: Data) {
        guard let frame = JarvisPhotoEncoder.voiceFrame(from: jpeg) else {
            errorMessage = JarvisVoiceLocalization.string(.frameUnavailable)
            return
        }
        guard !visualInputUnavailable else {
            errorMessage = JarvisVoiceLocalization.string(.visualUnavailable)
            return
        }
        guard let sessionClient, let httpClient, let voiceSessionID else {
            errorMessage = JarvisVoiceLocalization.string(.unavailable)
            return
        }
        let generation = sessionGeneration
        let itemID = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        photoSlot.begin(frame, id: itemID, sessionID: voiceSessionID)
        let question = JarvisVoiceLocalization.string(.photoQuestion)
        Task { @MainActor in
            do {
                // Sent once, to the session it was taken for; a reconnect never sends it on by itself.
                let delivered = try await httpClient.sendVoicePhoto(
                    frame, question: question, itemID: itemID, sessionID: voiceSessionID, to: sessionClient)
                guard self.sessionGeneration == generation else { return }
                // Asked again here: the session can be replaced while the answer comes back to the screen.
                guard delivered, sessionClient.isCurrentSession(voiceSessionID) else {
                    photoSlot.interrupted(itemID)
                    return
                }
                record(media: .photo, jpeg: frame)
                photoSlot.delivered(itemID)
            } catch {
                guard self.sessionGeneration == generation else { return }
                guard sessionClient.isCurrentSession(voiceSessionID) else {
                    photoSlot.interrupted(itemID)
                    return
                }
                errorMessage = JarvisVoiceLocalization.string(.frameUnavailable)
                photoSlot.failed(itemID)
            }
        }
    }

    func closePhoto() {
        photoSlot.close()
    }

    private func setScreenShare(_ id: String?) {
        guard screenBroadcast?.shareID != id else { return }
        screenBroadcast = id.map { VoiceScreenBroadcast(shareID: $0) }
        callScreenShare.watch(id)
        updateLiveStream()
        guard let sessionClient, let voiceSessionID else { return }
        Task { try? await sessionClient.setScreenShare(id, sessionID: voiceSessionID) }
    }

    /// Streams sampled frames of the live screen share or camera for the whole voice session, so Jarvis keeps
    /// receiving them and `watch_for` has a real source. The input is labelled as live screen or live camera.
    private func updateLiveStream() {
        liveStreamTask?.cancel()
        liveStreamTask = nil
        guard let httpClient, let voiceSessionID else { return }
        let source: VoiceScreenSource
        let capture: @Sendable () async -> SharedFrame?
        if let shareID = screenBroadcast?.shareID {
            source = .screen
            capture = { VoiceScreenShareBridge().latestShareFrame(matching: shareID).map { SharedFrame(jpeg: $0.jpeg) } }
        } else if isCameraEnabled, let camera {
            source = .camera
            // Sent only while the camera still shows what was taken, also after a slow sign-in token.
            capture = {
                camera.latestPicture().map { picture in
                    SharedFrame(jpeg: picture.jpeg) { camera.isShared(picture) }
                }
            }
        } else {
            return
        }
        let watch = VisionWatchClient(client: httpClient)
        liveStreamTask = Task {
            let feedId = UUID().uuidString
            await LiveFrameStreamer(
                source: source,
                shared: capture,
                post: { try await watch.post(sessionId: voiceSessionID, source: source, jpeg: $0, feedId: feedId) }
            ).run()
            await Task { await watch.stop(sessionId: voiceSessionID, source: source, feedId: feedId) }.value
        }
    }

    func startScreenShareMonitoring() {
        guard screenShareMonitorTask == nil else { return }
        screenShareMonitorTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                self.refreshScreenShareState()
                try? await Task.sleep(for: .milliseconds(500))
            }
        }
    }

    func stopScreenShareMonitoring() {
        screenShareMonitorTask?.cancel()
        screenShareMonitorTask = nil
    }

    func refreshScreenShareState() {
        guard isSessionActive, !isEnding, !visualInputUnavailable, voiceSessionID != nil else { return }
        if case .reconnecting = voiceState { return }
        let id = screenShareBridge.shareID
        if id == stoppedScreenID { return setScreenShare(nil) }
        if id != nil, isCameraEnabled, !isScreenSharing {
            let generation = sessionGeneration
            Task {
                guard sessionGeneration == generation, screenShareBridge.shareID == id, id != stoppedScreenID else { return }
                await stopCamera()
                if sessionGeneration == generation { refreshScreenShareState() }
            }
            return
        }
        setScreenShare(id)
    }

    func requestStopScreenSharing() {
        // The extension can keep its last heartbeat until it consumes the stop file.
        stoppedScreenID = screenShareBridge.shareID ?? screenBroadcast?.shareID ?? stoppedScreenID
        setScreenShare(nil)
        screenShareBridge.requestStop()
    }

    /// Typing is offered once the relay announced it on this call. It stays through a dropped connection so the
    /// draft and the notice are not lost, and never appears in CarPlay, while minimised or in a preview.
    var offersTyping: Bool {
        typedOffered && canUseControls && !startedFromCarPlay && !carPlayConnected && !isMinimized
    }

    var canSendTyped: Bool {
        if callModel == .live { return offersTyping && live.canSend }
        return offersTyping && typedInput.isAvailable && !typedInput.isSending
            && !typedDraft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Whether the last Send is still waiting for the call to confirm it. Live keeps this in its own call.
    var typedIsSending: Bool { callModel == .live ? live.isSending : typedInput.isSending }

    /// The core's notice for the last Send, from whichever call is running.
    var typedNotice: VoiceTypedInput.Notice? { callModel == .live ? live.typedNotice : typedInput.notice }

    /// Sends the draft into the live call once. It leaves the draft, the microphone, mute and screen context alone;
    /// the draft clears only when the relay confirms the message is saved. Nothing is ever sent a second time here.
    func sendTypedMessage() {
        if callModel == .live {
            guard offersTyping else { return }
            live.setDraft(typedDraft.text)
            live.send()
            return
        }
        // The press is bound to the conversation the relay confirmed and the signed-in session it is made in, so
        // the owner's History can later settle it for exactly that conversation. Without either it can only wait.
        let scope = VoiceHeldPress.Scope(epoch: sessionHandoffEpoch, sessionID: voiceSessionID)
        // Send again from a composer exactly as the last press left it retries that press under its own id. Any other
        // composer, including one edited away and back to the same words, is a new message under a new id.
        let origin = VoiceTypedInput.DraftOrigin(composer: typedDraft, claim: typedPressClaim)
        guard offersTyping, let client = sessionClient,
              let submission = typedInput.submit(
                  draft: typedDraft.text, scope: scope, launchOrigin: callLaunchOrigin, origin: origin
              ) else { return }
        let generation = sessionGeneration
        let id = submission.clientMessageID
        typedPressClaim = VoicePressClaim(clientMessageID: id, composer: typedDraft)
        typedSendSerial += 1
        let serial = typedSendSerial
        let captureSuspended = VoiceCaptureGate.isCaptureSuspended(
            isInterrupted: isAudioInterrupted, appleMapsIsSpeaking: mapSpeech.suppressMicrophone
        )
        typedReceiptTask?.cancel()
        typedReceiptTask = Task { [weak self] in
            try? await Task.sleep(for: Self.typedReceiptWait)
            guard !Task.isCancelled, let self, self.sessionGeneration == generation,
                  self.typedSendSerial == serial else { return }
            self.typedInput.outcomeUnknown(id)
        }
        Task { [weak self] in
            do {
                try await client.sendInputText(
                    clientMessageID: id, text: submission.text, captureSuspended: captureSuspended
                )
            } catch {
                guard let self, self.sessionGeneration == generation, self.typedSendSerial == serial else { return }
                self.typedReceiptTask?.cancel()
                if let failure = error as? VoiceProtocolError, failure == .invalidState {
                    self.typedInput.sendRefused(id)
                } else {
                    self.typedInput.outcomeUnknown(id)
                }
            }
        }
    }

    func dismissTypedNotice() {
        if callModel == .live {
            live.dismissTypedNotice()
        } else {
            typedInput.dismissNotice()
        }
    }

    /// The relay saved the message sent under `id`. The draft clears only while it is exactly as that press left it,
    /// by the press's own id and composer and never by its words: a later edit, or the same words typed again for
    /// another message, stays.
    private func typedMessageAccepted(id: String) {
        clearTypedDraftIfLeftBy(id)
        // Earlier speech falls silent only when interruption is on, and only the replies that existed when Send
        // was pressed. The receipt can come after the new reply started or finished, so playback removes exactly
        // those responses and never the answer to what the owner typed.
        guard typedInput.interruptsResponse else { return }
        if let activeResponseID, typedInput.isSilenced(responseID: activeResponseID) {
            self.activeResponseID = nil
        }
        audio.retirePlayback(responseIDs: typedInput.silencedResponses)
    }

    private func clearTypedDraftIfLeftBy(_ id: String) {
        guard let claim = typedPressClaim, claim.holds(clientMessageID: id, composer: typedDraft) else { return }
        _ = typedDraft.consume()
        typedPressClaim = nil
    }

    private func typedConnectionLost() {
        typedReceiptTask?.cancel()
        typedInput.connectionLost()
    }

    /// Asks the relay to stop one lookup it listed, by the exact pair it listed it with, once per tap. The call keeps
    /// going: nothing here cuts audio, mutes, stops a scroll or corrects a message, and a stop that is not answered shows
    /// as unconfirmed instead of being sent again.
    func stopLookup(_ row: VoiceWorkControl.Row) {
        guard row.canStop, let client = sessionClient else { return }
        let ref = row.ref
        Task { try? await client.stopWork(ref) }
    }

    func dismissLookup(_ row: VoiceWorkControl.Row) {
        guard let client = sessionClient else { return }
        let ref = row.ref
        Task { await client.dismissWork(ref) }
    }

    /// After a reconnect the relay has forgotten the dropped presses, so the server's own records answer instead. The
    /// exact owner-scoped lookup (`GET /conversation/submissions/{id}`, for the Voice session the press was made in)
    /// settles a press however far back it is; where it cannot answer, a bounded read of the owner's History still may.
    /// This only reads. Nothing is sent again; a press the server does not confirm, or one it marks as never handed to
    /// the model, stays unconfirmed with its draft and goes to Chat with the call. Reading nothing never means nothing was
    /// stored. An account or call that changed meanwhile is ignored.
    private func confirmTypedPressesFromHistory() {
        guard let httpClient, let epoch = sessionHandoffEpoch, epoch == typedHandoffInbox.currentEpoch else { return }
        let presses = typedInput.historyPresses(epoch: epoch)
        guard !presses.isEmpty else { return }
        typedHistoryTask?.cancel()
        let generation = sessionGeneration
        typedHistoryTask = Task { [weak self] in
            let chat = JarvisChatClient(client: httpClient)
            let outcomes = await VoicePressCheck.outcomes(
                for: presses,
                epoch: epoch,
                lookup: { try await chat.submission($0) },
                readPage: { sessionID, before in
                    try? await chat.history(limit: VoicePressHistorySearch.pageSize, before: before, sessionId: sessionID)
                },
                readMessage: { sessionID, id in
                    try? await chat.storedMessage(id: id, sessionId: sessionID)
                }
            )
            guard !Task.isCancelled, let self, self.sessionGeneration == generation,
                  self.sessionHandoffEpoch == epoch, epoch == self.typedHandoffInbox.currentEpoch else { return }
            for press in presses {
                guard case .stored(let receipt, _)? = outcomes[press.clientMessageID],
                      let stored = self.typedInput.settle(receipt, epoch: epoch) else { continue }
                self.typedPressStored(stored)
            }
        }
    }

    /// The owner's History holds a press the call lost track of. The draft clears only while it is still exactly as that
    /// press left it (never by its words), so a later edit, or the same words typed again, stays. This proves storage
    /// only: no reply is silenced and no answer is implied.
    private func typedPressStored(_ stored: VoiceTypedInput.StoredPress) {
        clearTypedDraftIfLeftBy(stored.clientMessageID)
    }

    /// True while typing was offered on this call but the connection is gone, so Send is off and the screen says why.
    var typedReconnecting: Bool {
        offersTyping && !(callModel == .live ? live.isTypingAvailable : typedInput.isAvailable)
    }

    // MARK: A Live call's source and replies

    /// Replies to typed messages that a Live call could not stand behind, one per message, until Dan dismisses them.
    var liveReplyNotices: [LiveReplyNotice] { callModel == .live ? live.replyNotices : [] }

    /// What Voice says about the camera or screen Dan asked for last in a Live call, when something needs saying.
    var liveSourceNotice: LiveVoiceSourceNotice? { callModel == .live ? live.sourceNotice : nil }

    /// The Home message this Live call was opened for changed or went, and the host said so for Dan's first ask: it was
    /// withheld before it was sent, or it was sent and got no answer. Shown while the call is open, until he dismisses it;
    /// nothing asks again, replays the message or swaps another in.
    var liveBriefingNotice: String? {
        guard callModel == .live, live.isRunning, let notice = live.briefingNotice else { return nil }
        return LiveVoiceCopy.briefingNotice(notice)
    }

    func dismissLiveBriefingNotice() {
        guard callModel == .live else { return }
        live.dismissBriefingNotice()
    }

    /// Moves each time a Live call asks for the system's broadcast sheet; the hidden picker on the Voice screen presents it.
    var liveBroadcastPickerToken: Int { live.broadcastPickerToken }

    /// Video and screen are shown as on only once the call's own evidence says so: while a picture is awaited or missing,
    /// the source notice carries the counts instead.
    var liveShowsCamera: Bool { callModel == .live && live.status(.camera) == .on }
    var liveShowsScreen: Bool { callModel == .live && live.status(.screen) == .on }

    /// The source is preparing, starting, on or without a picture, so Dan can stop it.
    func liveShareIsBusy(_ source: LiveShareSource) -> Bool { callModel == .live && live.status(source).isBusy }

    /// The live call has no video section, so the "+" popup says a new call is needed. A call whose host did not offer the
    /// reservation, or answered the offer's video with audio only, never gets one.
    var liveLacksVideo: Bool { callModel == .live && live.lacksVideo }

    /// The source can be started now in this call: the video section is there, the host has not withdrawn the source, and
    /// it is not already running. Another source that is running is switched away from, never added to.
    func liveCanStartShare(_ source: LiveShareSource) -> Bool { callModel == .live && live.canStartShare(source) }

    func startLiveShare(_ source: LiveShareSource) {
        guard callModel == .live, canUseControls else { return }
        live.startShare(source)
    }

    func stopLiveShare(_ source: LiveShareSource) {
        guard callModel == .live else { return }
        live.stopShare(source)
    }

    func restartLiveShare(_ source: LiveShareSource) {
        guard callModel == .live, canUseControls else { return }
        live.restartShare(source)
    }

    // MARK: A Live call's preview

    /// The camera Dan is sharing in this Live call, shown as it is captured; nil when the camera is not shared.
    var liveCameraPreviewFeed: (any LiveCameraFeed)? { callModel == .live ? live.cameraPreviewFeed : nil }

    /// The preview is put away; the camera is still shared.
    var isLivePreviewHidden: Bool { callModel == .live && live.isPreviewHidden }

    var canFlipLiveCamera: Bool { callModel == .live && live.canFlipCamera }

    func flipLiveCamera() {
        guard callModel == .live, canUseControls else { return }
        live.flipCamera()
    }

    func hideLivePreview() {
        guard callModel == .live else { return }
        live.hidePreview()
    }

    func showLivePreview() {
        guard callModel == .live else { return }
        live.showPreview()
    }

    /// A Live call ended on a fault and its usage has not been opened yet: the Voice message offers the check too.
    var liveOffersUsageCheck: Bool { callModel == .live && liveUsageCheckOffered && voiceState == .failed }

    /// The usage page is open or Dan closed the offer: Chat, Home and Voice stop offering it for this call.
    func dismissLiveUsageCheck() {
        liveUsageOffer.dismiss()
    }

    /// The host ended this Live call because a newer one took its place. Voice shows it as a notice, not a fault, and it
    /// starts nothing: the next call is Dan's own Start voice again.
    var liveWasReplaced: Bool { callModel == .live && voiceState == .failed && live.failure == .replaced }

    func dismissLiveReplyNotice(messageID: String) {
        guard callModel == .live else { return }
        live.dismissReplyNotice(messageID: messageID)
    }

    /// Ends the call's typed input. The draft and any unresolved uncertainty move to the handoff inbox for Chat when
    /// the call ends or fails, stamped with the epoch the call started in; a replaced session refuses it.
    private func resetTypedInput() {
        work = VoiceWorkControl()
        typedReceiptTask?.cancel()
        typedReceiptTask = nil
        typedHistoryTask?.cancel()
        typedHistoryTask = nil
        typedSendSerial += 1
        // A press whose outcome is unknown goes to Chat as its own request, never as the draft that syncs as unsent
        // text. The draft is that press's own copy only while the claim says it is exactly as that Send left it; any
        // later edit is the owner's newer words and goes on as an ordinary draft.
        let uncertain = typedInput.uncertainPresses
        let draftIsAPress = typedPressClaim.map { claim in
            uncertain.contains { claim.holds(clientMessageID: $0.clientMessageID, composer: typedDraft) }
        } ?? false
        typedPressClaim = nil
        if let epoch = sessionHandoffEpoch,
           let handoff = VoiceTypedHandoff(
               draft: draftIsAPress ? "" : typedDraft.text, presses: uncertain.map { VoiceTypedHandoff.Press($0) },
               notice: typedInput.uncertaintyNotice
           ) {
            typedHandoffInbox.deposit(handoff, epoch: epoch)
        }
        typedInput.reset()
        typedDraft = ComposerDraft()
        typedOffered = false
    }

    /// Chat adopts the handoff once. A Chat of another session epoch takes nothing.
    func takeTypedHandoff(epoch: Int) -> VoiceTypedHandoff? {
        typedHandoffInbox.take(epoch: epoch)
    }

    /// The signed-in session a handoff would be accepted for. Nil while that session is invalidated.
    var typedHandoffEpoch: Int? { typedHandoffInbox.currentEpoch }

    /// A Live call that ended leaves its unsent words and uncertain presses in the same inbox a Voice call uses, so the
    /// same Chat takes them once and the same rules keep them apart. False when the signed-in session moved on.
    @discardableResult
    func depositLiveHandoff(_ handoff: VoiceTypedHandoff, epoch: Int) -> Bool {
        typedHandoffInbox.deposit(handoff, epoch: epoch)
    }

    /// True while a Realtime call is starting, running, ending or minimised, so a Live call is never opened beside it:
    /// both would need the microphone. A Live call is not counted, and neither is one that has failed.
    var isRealtimeBusy: Bool {
        sessionClient != nil
            || (callModel == .realtime && (isSessionActive || isStarting || isEnding || isMinimized))
    }

    /// Sign-out, revocation or an expired session: nothing waiting or still running may reach the next account.
    /// Called synchronously, before the shell is replaced, so no end or failure path can slip a handoff in later.
    func invalidateTypedHandoff() {
        // Stopping first: what a running call hands over is dropped with the rest.
        stopForLostAccess()
        typedHandoffInbox.invalidate()
        sessionHandoffEpoch = nil
        stagedLaunchOrigin = nil
        stagedHomeBriefing = nil
        callLaunchOrigin = nil
        liveUsageOffer.withdraw()
    }

    /// Chat names itself as the originating Chat just before it opens Voice. Only a call that has not started takes it;
    /// a call already running keeps the origin it began with, and an unusable origin stages nothing.
    func stageLaunchOrigin(_ origin: VoiceHeldPress.LaunchOrigin?) {
        stagedLaunchOrigin = (sessionClient == nil && !isStarting && !startResolver.isResolving
            && !live.isPreparing && !live.isRunning) ? origin : nil
    }

    func clearLaunchOrigin() {
        stagedLaunchOrigin = nil
    }

    /// Home names the message Dan has selected just before it opens Voice. Only a call that has not started takes it, so
    /// a call already running is never given one; nothing stages a message that is not there. `onRefused` runs once
    /// when a call could not use it.
    func stageHomeBriefing(_ ref: JarvisHomeBriefingRef?, onRefused: (@MainActor () -> Void)? = nil) {
        let canStage = sessionClient == nil && !isStarting && !startResolver.isResolving
            && !live.isPreparing && !live.isRunning
        stagedHomeBriefing = canStage ? ref : nil
        if canStage { homeBriefingRefusal = JarvisHomeBriefingRefusal(onRefused) }
    }

    func clearHomeBriefing() {
        stagedHomeBriefing = nil
    }

    /// The shell moved to a new session epoch (sign-in or sign-out finished). Calls started earlier stay refused. The
    /// Voice screen is built again for the new epoch, and that is not an opening of Dan's: it starts nothing itself.
    func activateTypedHandoff(epoch: Int) {
        typedHandoffInbox.activate(epoch: epoch)
        automaticStart.sessionChanged()
    }

    private func receive(_ message: VoiceServerMessage) {
        // The accepted receipt names the press it settles by its id; the saved words say nothing about which one it was.
        let outcome = typedInput.receive(message)
        if case .accepted = outcome, case .inputTextReceipt(let id, _) = message { typedMessageAccepted(id: id) }
        // The timeout ends only when the message it waits for was answered. A late receipt for an earlier
        // message leaves the pending one, and its timeout, alone.
        if !typedInput.isSending { typedReceiptTask?.cancel() }
        if typedInput.isAvailable { typedOffered = true }
        switch message {
        case .inputTextReady:
            // The relay forgot any press the dropped connection left unknown; the owner's History can still name it.
            confirmTypedPressesFromHistory()
        case .inputTextReceipt, .replyUnavailable:
            // The typed-input state already took these; they carry no audio, caption or session change.
            break
        case .workStopReady, .workActive, .workStopResult:
            // The client keeps the work state per connection and publishes it; nothing here reads or answers it.
            break
        case .homeBriefing:
            // Only a Live call sends it, and Live reports it through `LiveVoiceCall`, not this Realtime path.
            break
        case .transcriptionDelta, .assistantTranscriptDelta:
            captions.receive(message)
        case .responseCreated(let responseID, _):
            captions.receive(message)
            activeResponseID = responseID
        case .activity(let activity):
            // The relay can start generating speech before the player has an audible buffer.
            // Keep the pending state until playback starts or the relay explicitly returns to listening.
            if activity != .speaking { relayThinking = activity == .thinking }
            updateSpeechPresentation()
        case .toolStarted(let id, let running):
            toolActivity.started(id, running: running, at: Date())
            refreshToolActivity()
        case .toolFinished(let id, let running):
            toolActivity.finished(id, running: running, at: Date())
            refreshToolActivity()
        case .sessionReady(let sessionID, let ready):
            clearToolActivity()
            screenBroadcast = nil
            voiceSessionID = String(sessionID)
            photoSlot.sessionReady(String(sessionID))
            callSettings = ready
            updateLiveStream()
            refreshScreenShareState()
            beginAudioIfNeeded()
        case .sessionEnded:
            let generation = sessionGeneration
            Task {
                guard sessionGeneration == generation else { return }
                await end()
            }
        case .sessionFailed(let retryable, _):
            audio.stopPlayback()
            activeResponseID = nil
            if !retryable {
                errorMessage = JarvisVoiceLocalization.string(.unavailable)
            }
        case .transcriptionCompleted(let transcript, let itemID, let shareID):
            captions.receive(message)
            if isCameraEnabled { inspectCameraTurn(transcript, itemID: itemID) }
            else if let broadcast = screenBroadcast,
                    broadcast.matches(transcriptShareID: shareID, settings: callSettings) {
                inspectScreenTurn(itemID: itemID, broadcast: broadcast)
            }
        case .audioDelta(_, let base64, let responseID, _):
            // A reply an accepted message interrupted stays silent; one that starts after the send plays.
            guard !typedInput.isSilenced(responseID: responseID) else { break }
            mapSpeech.stop()
            do {
                try audio.enqueuePlayback(base64, responseID: responseID)
                updateSpeechPresentation()
                if let pcm16 = try? VoiceAudioCodec.decodePCM16(base64) {
                    liveActivity.update(state: voiceState, isMuted: isMuted, pcm16: pcm16)
                }
            } catch {
                errorMessage = JarvisVoiceLocalization.string(.playbackUnavailable)
            }
        case .responseDone(let responseID):
            captions.receive(message)
            audio.finishPlayback(responseID: responseID)
            if activeResponseID == responseID { activeResponseID = nil }
        case .responseCancelled(let responseID):
            captions.receive(message)
            // response.done usually arrives while the answer is still queued, so no active response matches here.
            let cancellation = VoiceCancelledPlayback.plan(cancelled: responseID, active: activeResponseID)
            audio.retirePlayback(responseIDs: cancellation.retiredResponseIDs)
            if cancellation.clearsActiveResponse { activeResponseID = nil }
        case .visualContext:
            // The caption path is a working fallback, not a failure.
            break
        case .screenContextUnavailable(_, let reason):
            if reason == "not_supported" {
                disableVisualInput()
            } else if let reason, let message = Self.visualFailure(reason) {
                errorMessage = message
            }
        case .unknown:
            break
        }
    }

    private func clearToolActivity() {
        guard screenshotState == nil else { return }
        toolActivity.reset()
        refreshToolActivity()
    }

    /// Shows acting while a tool runs and looks again when a lost finish would lapse or a quick tool's moment ends, so
    /// acting never sticks.
    private func refreshToolActivity() {
        guard screenshotState == nil else { return }
        let now = Date()
        isActivelyRunningTool = toolActivity.isRunning(at: now)
        isRunningTool = toolActivity.isShown(at: now)
        toolLapseTask?.cancel()
        toolLapseTask = nil
        guard isRunningTool, let lapse = toolActivity.shownChangesAt(now) else { return }
        toolLapseTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, lapse.timeIntervalSinceNow) + 0.5))
            guard !Task.isCancelled else { return }
            self?.refreshToolActivity()
        }
    }

    private func beginAudioIfNeeded() {
        guard screenshotState == nil, captureTask == nil else { return }
        do {
            let stream = try audio.startCapture()
            _ = interruptionMachine.apply(.sessionStarted)
            isAudioInterrupted = false
            stateBeforeInterruption = nil
            isOnSpeaker = Self.usesSpeaker
            let notifications = NotificationCenter.default
            audioRouteObserver = notifications.publisher(for: AVAudioSession.routeChangeNotification)
                .merge(with: notifications.publisher(for: .AVAudioEngineConfigurationChange))
                .merge(with: notifications.publisher(for: AVAudioSession.interruptionNotification))
                .receive(on: DispatchQueue.main)
                .sink { [weak self] notification in
                    guard let self, self.captureTask != nil else { return }
                    if notification.name == AVAudioSession.interruptionNotification {
                        self.handleAudioInterruption(notification)
                        return
                    }
                    self.isOnSpeaker = Self.usesSpeaker
                    if let engine = notification.object as? AVAudioEngine {
                        do { try self.audio.resumeAfterConfigurationChange(engine) }
                        catch { self.failAudioCapture() }
                    }
                }
            isAudioReady = false
            let generation = sessionGeneration
            startCaptureReadinessWatch(generation: generation)
            if let sessionID = liveActivitySessionID {
                let language = appLanguage
                do {
                    try liveActivity.start(sessionID: sessionID)
                    liveActivity.update(state: voiceState, isMuted: isMuted)
                } catch {
                    errorMessage = VoiceLiveActivityCopy.updateFailed.text(language: language)
                }

            }
            captureTask = Task { @MainActor [weak self] in
                for await pcm16 in stream {
                    guard let self, !Task.isCancelled, self.sessionGeneration == generation else { return }
                    guard !self.isAudioInterrupted, !pcm16.isEmpty else { continue }
                    // Silence still produces PCM frames. A running engine alone
                    // does not prove the microphone tap actually started.
                    if !self.isAudioReady {
                        self.isAudioReady = true
                        self.captureReadinessTask?.cancel()
                        self.captureReadinessTask = nil
                    }
                    if self.voiceState != .speaking {
                        self.liveActivity.update(state: self.voiceState, isMuted: self.isMuted, pcm16: pcm16)
                    }
                    guard VoiceCaptureGate.allowsRelayFrame(
                        self.voiceState, isMuted: self.isMuted, isInterrupted: self.isAudioInterrupted,
                        appleMapsIsSpeaking: self.mapSpeech.suppressMicrophone
                    ) else { continue }
                    guard let client = self.sessionClient else { continue }
                    do {
                        try await client.sendAudio(pcm16, carPlay: self.startedFromCarPlay)
                    } catch {
                        guard !Task.isCancelled, self.sessionGeneration == generation else { return }
                        // A reconnect can overlap this send; its existing recovery owns that case.
                        if case .reconnecting = await client.state() { continue }
                        self.failAudioCapture()
                        return
                    }
                }
                guard let self, !Task.isCancelled, self.sessionGeneration == generation else { return }
                self.failAudioCapture()
            }
        } catch {
            failAudioCapture()
        }
    }

    private var appLanguage: JarvisAppLanguage {
        .default
    }

    private func startCaptureReadinessWatch(generation: Int) {
        captureReadinessTask?.cancel()
        captureReadinessTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            guard let self, self.sessionGeneration == generation, !self.isAudioReady, !self.isAudioInterrupted else { return }
            self.failAudioCapture()
        }
    }

    private func handleAudioInterruption(_ notification: Notification) {
        guard let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }
        switch type {
        case .began:
            guard interruptionMachine.apply(.interruptionBegan) == .pauseAndStartTimeout else { return }
            isAudioInterrupted = true
            stateBeforeInterruption = voiceState
            isAudioReady = false
            captureReadinessTask?.cancel()
            captureReadinessTask = nil
            audio.pauseForInterruption()
            voiceState = .reconnecting(attempt: 0)
            liveActivity.update(state: voiceState, isMuted: isMuted)
            let generation = sessionGeneration
            interruptionTimeoutTask?.cancel()
            interruptionTimeoutTask = Task { @MainActor [weak self] in
                do { try await Task.sleep(for: .seconds(VoiceAudioInterruptionStateMachine.timeoutSeconds)) }
                catch { return }
                guard let self, self.sessionGeneration == generation, !self.isEnding else { return }
                guard self.interruptionMachine.apply(.interruptionTimedOut) == .endCall else { return }
                await self.end(returnToChat: !self.startedFromCarPlay)
            }
        case .ended:
            let options = (notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt)
                .map(AVAudioSession.InterruptionOptions.init(rawValue:)) ?? []
            let action = interruptionMachine.apply(.interruptionEnded(shouldResume: options.contains(.shouldResume)))
            guard case .resume(let reactivateSession) = action else { return }
            interruptionTimeoutTask?.cancel()
            interruptionTimeoutTask = nil
            guard !isEnding, isSessionActive, captureTask != nil else {
                isAudioInterrupted = false
                stateBeforeInterruption = nil
                return
            }
            do {
                try audio.resumeAfterInterruption(reactivateSession: reactivateSession)
                isAudioInterrupted = false
                let restored = stateBeforeInterruption ?? .listening
                stateBeforeInterruption = nil
                voiceState = restored
                isOnSpeaker = Self.usesSpeaker
                liveActivity.update(state: voiceState, isMuted: isMuted)
                updateSpeechPresentation()
                startCaptureReadinessWatch(generation: sessionGeneration)
            } catch {
                isAudioInterrupted = false
                stateBeforeInterruption = nil
                failAudioCapture()
            }
        @unknown default:
            break
        }
    }

    private func failAudioCapture() {
        // Ignore already-queued ready/listening callbacks from this failed client.
        sessionGeneration += 1
        errorMessage = JarvisVoiceLocalization.string(.microphoneUnavailable)
        connectionPresentationState = connectionPresentationMachine.apply(.connectionDropped)
        voiceState = .failed
        let generation = sessionGeneration
        Task {
            guard sessionGeneration == generation else { return }
            await resetFailedSession()
        }
    }

    private var canSendAudio: Bool {
        VoiceCaptureGate.callAcceptsAudio(voiceState, isInterrupted: isAudioInterrupted)
    }

    private func stopAudio() {
        mapSpeech.stop()
        interruptionTimeoutTask?.cancel()
        interruptionTimeoutTask = nil
        _ = interruptionMachine.apply(.sessionEnded)
        isAudioInterrupted = false
        stateBeforeInterruption = nil
        captureReadinessTask?.cancel()
        captureReadinessTask = nil
        captureTask?.cancel()
        captureTask = nil
        audioRouteObserver = nil
        audio.stop()
        isOnSpeaker = false
        isAudioReady = false
    }

    private func updateSpeechPresentation() {
        guard sessionReportsSpeech, !isEnding, !isAudioInterrupted else { return }
        let next: VoiceSessionState = audio.isPlayingSpeech ? .speaking : (relayThinking ? .thinking : .listening)
        guard voiceState != next else { return }
        voiceState = next
        liveActivity.update(state: next, isMuted: isMuted)
    }

    private func receiveSessionState(_ state: VoiceSessionState) {
        sessionReportsSpeech = state == .speaking
        if case .reconnecting = state {
            typedConnectionLost()
            setScreenShare(nil)
        }
        if isAudioInterrupted {
            if state == .failed || state == .ended {
                interruptionTimeoutTask?.cancel()
                interruptionTimeoutTask = nil
                _ = interruptionMachine.apply(.sessionEnded)
                isAudioInterrupted = false
                stateBeforeInterruption = nil
            } else {
                switch state {
                case .thinking, .listening:
                    connectionPresentationState = connectionPresentationMachine.apply(.connected)
                case .reconnecting:
                    connectionPresentationState = connectionPresentationMachine.apply(.connectionDropped)
                    activeResponseID = nil
                    audio.stopPlayback()
                case .connecting where connectionPresentationState == .lost:
                    connectionPresentationState = connectionPresentationMachine.apply(.retryRequested)
                case .idle, .connecting, .speaking, .failed, .ended:
                    break
                }
                stateBeforeInterruption = state
                if case .reconnecting = state {
                    voiceState = state
                    liveActivity.update(state: state, isMuted: isMuted)
                }
                return
            }
        }
        if sessionReportsSpeech {
            updateSpeechPresentation()
            return
        }
        switch state {
        case .thinking, .listening:
            connectionPresentationState = connectionPresentationMachine.apply(.connected)
        case .reconnecting:
            connectionPresentationState = connectionPresentationMachine.apply(.connectionDropped)
            activeResponseID = nil
            audio.stopPlayback()
        case .connecting where connectionPresentationState == .lost:
            connectionPresentationState = connectionPresentationMachine.apply(.retryRequested)
        case .failed:
            connectionPresentationState = connectionPresentationMachine.apply(.retryFailed)
        case .ended:
            connectionPresentationState = connectionPresentationMachine.apply(.ended)
        case .idle, .connecting, .speaking:
            break
        }
        voiceState = state
        liveActivity.update(state: state, isMuted: isMuted)
        guard state == .failed else { return }
        let generation = sessionGeneration
        Task {
            guard sessionGeneration == generation else { return }
            await resetFailedSession()
        }
    }

    private func markRetryFailedIfNeeded() {
        guard connectionPresentationState == .retrying else { return }
        connectionPresentationState = connectionPresentationMachine.apply(.retryFailed)
    }

    private func resetFailedSession() async {
        guard voiceState == .failed, sessionClient != nil, !isEnding else { return }
        isEnding = true
        defer { isEnding = false }
        sessionGeneration += 1
        isStarting = false
        if errorMessage == nil { errorMessage = JarvisVoiceLocalization.string(.unavailable) }
        let failedClient = sessionClient
        releaseFailedCall()
        await liveActivity.end()
        if let failedClient { try? await failedClient.end() }
    }

    private func inspectCameraTurn(_ question: String, itemID: String) {
        guard let sessionClient, let voiceSessionID else { return }
        guard let httpClient, let camera, let picture = camera.latestPicture() else {
            Task { try? await sessionClient.sendScreenContextUnavailable(
                itemID: itemID,
                reason: .captureFailed,
                sessionID: voiceSessionID
            ) }
            return
        }
        let generation = sessionGeneration
        Task { @MainActor in
            // The question stays with the session it was asked in: once a reconnect or another call replaces that,
            // nothing of it is sent, shown or answered.
            do {
                guard self.sessionGeneration == generation, sessionClient.isCurrentSession(voiceSessionID) else { return }
                // Only what Dan still shares is sent or answered about; the same zoom coming back does not revive it.
                var frame: VoiceScreenFrame?
                if self.camera === camera {
                    frame = try await httpClient.uploadVoiceFrame(
                        sessionId: voiceSessionID,
                        jpeg: picture.jpeg,
                        question: question,
                        turnId: itemID,
                        whileShared: { camera.isShared(picture) && sessionClient.isCurrentSession(voiceSessionID) }
                    )
                }
                guard self.sessionGeneration == generation, sessionClient.isCurrentSession(voiceSessionID) else { return }
                // Asked again here: Dan may have acted while the answer was on its way back.
                guard let frame, self.camera === camera, camera.isShared(picture) else {
                    // Jarvis answers the question without a picture.
                    try? await sessionClient.sendScreenContextUnavailable(
                        itemID: itemID, reason: .captureFailed, sessionID: voiceSessionID
                    )
                    return
                }
                let context = try VoiceScreenContext(
                    source: .camera,
                    capturedAt: frame.capturedAt,
                    question: question,
                    frameId: frame.frameId,
                    itemId: itemID
                )
                if try await sessionClient.sendScreenContext(context, sessionID: voiceSessionID),
                   self.sessionGeneration == generation, sessionClient.isCurrentSession(voiceSessionID) {
                    record(media: .video, jpeg: picture.jpeg)
                }
            } catch {
                guard self.sessionGeneration == generation, sessionClient.isCurrentSession(voiceSessionID) else { return }
                errorMessage = JarvisVoiceLocalization.string(.frameUnavailable)
                try? await sessionClient.sendScreenContextUnavailable(
                    itemID: itemID,
                    reason: .visionFailed,
                    sessionID: voiceSessionID
                )
            }
        }
    }

    private func record(media kind: VoiceSentMedia.Kind, jpeg: Data) {
        sentMedia = Array((sentMedia + [VoiceSentMedia(kind: kind, jpeg: jpeg)]).suffix(3))
    }

    private func inspectScreenTurn(itemID: String, broadcast: VoiceScreenBroadcast) {
        guard let httpClient, let voiceSessionID, let sessionClient else { return }
        guard screenInspections[itemID] == nil else { return }
        let frame = screenShareBridge.latestShareFrame(matching: broadcast.shareID)
        let generation = sessionGeneration
        screenInspections[itemID] = Task { @MainActor in
            defer {
                if self.screenBroadcast === broadcast { self.screenInspections[itemID] = nil }
            }
            let reply = await broadcast.reply(itemID: itemID, frame: frame, marker: {
                guard self.sessionGeneration == generation, self.voiceSessionID == voiceSessionID,
                      self.isSessionActive, !self.isEnding, !self.visualInputUnavailable else { return nil }
                return self.screenShareBridge.shareID
            }) { jpeg, turnID in
                self.record(media: .screen, jpeg: jpeg)
                return try await httpClient.inspectVoiceScreenFrame(sessionId: voiceSessionID, jpeg: jpeg, turnId: turnID)
            }
            guard let reply, self.screenBroadcast === broadcast, self.screenShareBridge.shareID == broadcast.shareID,
                  self.sessionGeneration == generation, self.voiceSessionID == voiceSessionID else { return }
            try? await sessionClient.sendScreenReply(reply, sessionID: voiceSessionID)
        }
    }

    private static func message(for error: any Error) -> String {
        guard let error = error as? JarvisClientError else { return JarvisVoiceLocalization.string(.unavailable) }
        switch error {
        case .signInRequired:
            return JarvisVoiceLocalization.string(.signInError)
        case .notOwner:
            return JarvisVoiceLocalization.string(.unavailable)
        case .rateLimited:
            return JarvisVoiceLocalization.string(.tryLater)
        case .serviceUnavailable, .networkFailure, .timedOut:
            return JarvisVoiceLocalization.string(.unavailable)
        default:
            return JarvisVoiceLocalization.string(.unavailable)
        }
    }

    /// Only real failures reach the user. A rate-limited or momentarily missing frame in a continuous stream is
    /// expected, and unknown reasons are not shown as "image unavailable" while the image still works.
    static func visualFailure(_ reason: String) -> String? {
        switch reason {
        case "daily_limit", "budget_exhausted":
            return JarvisVoiceLocalization.string(.imageLimit)
        case "budget_unavailable":
            return JarvisVoiceLocalization.string(.imageUnavailable)
        default:
            return nil
        }
    }

    private func disableVisualInput() {
        guard !visualInputUnavailable else { return }
        visualInputUnavailable = true
        camera?.stop()
        camera = nil
        isCameraEnabled = false
        closePhoto()
        sentMedia = []
        requestStopScreenSharing()
        updateLiveStream()
        errorMessage = JarvisVoiceLocalization.string(.visualUnavailable)
        Task {
            try? await sessionClient?.setCameraState(on: false)
        }
    }
}

struct MissingVoiceAccessTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String {
        throw JarvisClientError.signInRequired
    }

    func requestSignIn() async {
        NotificationCenter.default.post(name: .jarvisSignInRequired, object: nil)
    }
}

struct VoiceSentMedia: Identifiable {
    enum Kind { case photo, video, screen }

    let id = UUID()
    let kind: Kind
    let jpeg: Data
}
