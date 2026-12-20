import AVFoundation
import Foundation
import JarvisCore
import OSLog

final class VoiceAudioEngine: @unchecked Sendable {
    private var engine = AVAudioEngine()
    private var player = AVAudioPlayerNode()
    private let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: Double(VoiceAudioFormat.sampleRate),
        channels: AVAudioChannelCount(VoiceAudioFormat.channels),
        interleaved: false
    )!
    private let lock = NSLock()
    private var converter: AVAudioConverter?
    private var captureContinuation: AsyncStream<Data>.Continuation?
    private var captureDropped = false
    private var captureDropCount = 0
    private var playbackLedger = VoicePlaybackLedger()
    /// Buffers on the player that have not played, so a retired response can leave the others in place.
    private var queuedBuffers: [Int: AVAudioPCMBuffer] = [:]
    /// Bumped whenever the player is rebuilt, so a completion callback of a buffer that was stopped is ignored.
    private var playbackEpoch = 0
    private var playbackFinished: (@Sendable (String, Bool) -> Void)?
    private var playbackActivityChanged: (@Sendable () -> Void)?
    var isPlayingSpeech: Bool {
        lock.lock()
        defer { lock.unlock() }
        return playbackLedger.isPlayingSpeech
    }

    /// How loud the microphone and Jarvis's own playback are right now (0 to 1), for the orb. Never audio or text.
    var captureLevel: Double {
        lock.lock()
        defer { lock.unlock() }
        return Double(captureLevelValue)
    }

    var playbackLevel: Double {
        lock.lock()
        defer { lock.unlock() }
        return Double(playbackLevelValue)
    }

    /// RMS of the first channel, scaled so ordinary speech reaches the middle of the range.
    private static func level(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var sum: Float = 0
        for frame in 0..<Int(buffer.frameLength) { sum += channel[frame] * channel[frame] }
        return min(1, (sum / Float(buffer.frameLength)).squareRoot() * 5)
    }

    private func installPlaybackTap() {
        guard !hasPlaybackTap else { return }
        engine.mainMixerNode.installTap(onBus: 0, bufferSize: 1_024, format: nil) { [weak self] buffer, _ in
            let value = Self.level(buffer)
            self?.lock.lock()
            self?.playbackLevelValue = value
            self?.lock.unlock()
        }
        hasPlaybackTap = true
    }

    private func removePlaybackTap() {
        if hasPlaybackTap {
            engine.mainMixerNode.removeTap(onBus: 0)
            hasPlaybackTap = false
        }
        lock.lock()
        captureLevelValue = 0
        playbackLevelValue = 0
        lock.unlock()
    }
    private var hasCaptureTap = false
    private var hasPlaybackTap = false
    private var captureLevelValue: Float = 0
    private var playbackLevelValue: Float = 0
    private var hasPlaybackGraph = false
    private var ownsActiveSession = false
    private var isInterrupted = false
    private let controlLock = NSLock()
    private let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "Jarvis", category: "WatchAudio")
    private var stats = CaptureStats()
    private var activeMode: AVAudioSession.Mode = .voiceChat
    private var activeTolerateDrops = false
    private var silenceRecovered = false
    private var generation = WatchCaptureGeneration()
    private var monoFormat: AVAudioFormat?
    private var monoScratch: AVAudioPCMBuffer?
    #if os(watchOS)
    private var captureRoute: Route?
    private var requestsVoiceProcessing = false
    private var pcmBufferCount = 0

    var convertedBuffers: Int {
        lock.lock()
        defer { lock.unlock() }
        return pcmBufferCount
    }

    var isVoiceProcessingEnabled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return stats.voiceProcessing
    }

    private struct Route: Equatable {
        let inputs: [String]
        let outputs: [String]

        init() {
            // The converter follows the actual buffer format. Session rate and channel count can settle after start.
            let route = AVAudioSession.sharedInstance().currentRoute
            inputs = route.inputs.map(\.uid)
            outputs = route.outputs.map(\.uid)
        }
    }
    #endif

    /// What the microphone tap actually delivered, measured before any conversion.
    struct CaptureStats {
        var buffers = 0
        var channels = 0
        var sampleRate = 0.0
        var peak: Float = 0
        var voiceProcessing = false
    }

    static func requestMicrophonePermission() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { continuation.resume(returning: $0) }
        }
    }

    /// `mode` is tried first. With `alternateMode`, a microphone that delivers exact digital silence for the first
    /// seconds is restarted once in that mode, because a session mode can leave the input dead without any error.
    func startCapture(
        tolerateDrops: Bool = false, mode: AVAudioSession.Mode = .voiceChat, alternateMode: AVAudioSession.Mode? = nil,
        useVoiceProcessing: Bool = false
    ) throws -> AsyncStream<Data> {
        controlLock.lock()
        defer { controlLock.unlock() }
        isInterrupted = false
        let token = generation.begin()
        let stream = AsyncStream<Data>(bufferingPolicy: tolerateDrops ? .bufferingNewest(16) : .bufferingOldest(16)) { continuation in
            lock.lock()
            captureDropped = false
            captureDropCount = 0
            captureContinuation = continuation
            stats = CaptureStats()
            silenceRecovered = false
            lock.unlock()
        }
        activeTolerateDrops = tolerateDrops
        #if os(watchOS)
        requestsVoiceProcessing = useVoiceProcessing
        #endif
        do {
            try attachInput(mode: mode)
        } catch {
            generation.end()
            lock.lock()
            captureContinuation?.finish()
            captureContinuation = nil
            lock.unlock()
            throw error
        }
        if let alternateMode { scheduleSilenceCheck(alternate: alternateMode, token: token) }
        return stream
    }

    /// Session, graph, tap and engine start. Shared by the first start and the silence recovery, which keeps the
    /// consumer's stream: it only ever sees audio, never the restart.
    private func attachInput(
        mode: AVAudioSession.Mode,
        configureAudioSession: Bool = true,
        preferSpeakerOnBareHandset: Bool = true
    ) throws {
        // Activating playAndRecord can change the hardware route on first use.
        // Build the graph only after that, rather than against the previous session.
        if configureAudioSession { try configureSession(mode: mode) }
        #if os(watchOS)
        guard AVAudioSession.sharedInstance().isInputAvailable else { throw VoiceAudioEngineError.captureUnavailable }
        if requestsVoiceProcessing && mode == .voiceChat {
            // Switch the stopped I/O graph before connecting the speaker or negotiating the microphone format.
            try engine.inputNode.setVoiceProcessingEnabled(true)
        }
        #elseif os(iOS)
        if mode == .voiceChat && !engine.inputNode.isVoiceProcessingEnabled {
            // Chat mode without Voice I/O lowers the system playback level.
            do {
                try engine.inputNode.setVoiceProcessingEnabled(true)
            } catch {
                log.notice("Voice processing unavailable; continuing on the current audio route")
            }
        }
        // Voice I/O can renegotiate the route. Pick speaker only at call start on the bare handset.
        let session = AVAudioSession.sharedInstance()
        if configureAudioSession && preferSpeakerOnBareHandset
            && session.currentRoute.outputs.contains(where: { $0.portType == .builtInReceiver }) {
            do { try session.overrideOutputAudioPort(.speaker) }
            catch { log.notice("Built-in speaker override unavailable; using the active call route") }
        }
        #endif
        if !hasPlaybackGraph {
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: targetFormat)
            hasPlaybackGraph = true
        }
        let input = engine.inputNode
        let inputFormat = input.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            throw VoiceAudioEngineError.captureUnavailable
        }
        #if os(watchOS)
        let converter: AVAudioConverter? = nil
        #else
        guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
            throw VoiceAudioEngineError.captureUnavailable
        }
        #endif
        lock.lock()
        activeMode = mode
        self.converter = converter
        stats = CaptureStats()
        stats.voiceProcessing = input.isVoiceProcessingEnabled
        lock.unlock()
        // Use the negotiated format. A route change can change the hardware sample rate.
        input.installTap(onBus: 0, bufferSize: 1_024, format: nil) { [weak self] buffer, _ in
            guard let self else { return }
            self.measure(buffer)
            guard let data = self.convert(buffer) else { return }
            self.lock.lock()
            let continuation = self.captureContinuation
            #if os(watchOS)
            let finishOnDrop = !self.activeTolerateDrops
            if continuation != nil, !data.isEmpty { self.pcmBufferCount += 1 }
            #else
            // Dictation needs a complete recording. A live call can keep streaming after a dropped buffer.
            let finishOnDrop = self.activeMode == .measurement && !self.activeTolerateDrops
            #endif
            self.lock.unlock()
            if let result = continuation?.yield(data), case .dropped = result {
                self.lock.lock()
                self.captureDropped = true
                self.captureDropCount += 1
                self.lock.unlock()
                if finishOnDrop { continuation?.finish() }
            }
        }
        hasCaptureTap = true
        installPlaybackTap()
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            hasCaptureTap = false
            removePlaybackTap()
            throw error
        }
        #if os(watchOS)
        captureRoute = Route()
        #endif
        log.info("Capture started: \(self.sessionDescription(inputFormat: inputFormat), privacy: .public)")
    }

    #if os(watchOS)
    var capturedBuffers: Int {
        lock.lock()
        defer { lock.unlock() }
        return stats.buffers
    }

    func needsRouteRecovery(changedEngine: AVAudioEngine? = nil, buffersBeforeSettling: Int? = nil) -> Bool {
        controlLock.lock()
        defer { controlLock.unlock() }
        if let changedEngine, changedEngine !== engine { return false }
        guard hasCaptureTap else { return false }
        guard engine.isRunning else { return true }
        let route = Route()
        guard captureRoute != route else { return false }
        // watchOS may finish assigning its speaker after the microphone tap is already delivering.
        if let buffersBeforeSettling, capturedBuffers > buffersBeforeSettling,
           !route.inputs.isEmpty, !route.outputs.isEmpty {
            captureRoute = route
            return false
        }
        return true
    }

    func recoverRoute(attempt: Int, usePlainAudio: Bool = false, forceRestart: Bool = false) throws {
        controlLock.lock()
        defer { controlLock.unlock() }
        guard forceRestart || !engine.isRunning || captureRoute != Route() else { return }
        if attempt > 1 || usePlainAudio { requestsVoiceProcessing = false }
        // First rebuild against the route the OS has just activated. Reapplying the session
        // category here can cause another route-change notification during startup.
        let mode: AVAudioSession.Mode = attempt >= 3 || usePlainAudio ? .default : activeMode
        try restartInput(mode: mode, configureAudioSession: attempt > 1 || mode != activeMode)
    }

    #endif

    private func replaceGraph() {
        // An engine configuration change can leave the old nodes connected in the old hardware format.
        engine = AVAudioEngine()
        player = AVAudioPlayerNode()
        hasPlaybackGraph = false
        #if os(watchOS)
        captureRoute = nil
        #endif
    }

    #if os(iOS)
    /// A headset change can stop the graph. Keep the capture stream and the owner's chosen output.
    func resumeAfterConfigurationChange(_ changedEngine: AVAudioEngine) throws {
        controlLock.lock()
        defer { controlLock.unlock() }
        guard changedEngine === engine, ownsActiveSession, hasCaptureTap, !engine.isRunning else { return }
        stopCaptureGraph()
        drainPlayback()
        replaceGraph()
        try attachInput(mode: activeMode, configureAudioSession: false, preferSpeakerOnBareHandset: false)
    }

    /// A system interruption (phone call, Siri, navigation prompt) suspends audio. Stop the graph while
    /// keeping the capture stream alive so the session can resume cleanly when the interruption ends.
    func pauseForInterruption() {
        controlLock.lock()
        defer { controlLock.unlock() }
        guard ownsActiveSession else { return }
        isInterrupted = true
        stopCaptureGraph()
        drainPlayback()
    }

    /// Rebuilds the capture graph after an interruption ends, preserving the owner's chosen output route.
    /// When `reactivateSession` is false (missing `.shouldResume`), tries the same graph rebuild as a
    /// configuration change and fails only if rebuilding throws.
    func resumeAfterInterruption(reactivateSession: Bool) throws {
        controlLock.lock()
        defer { controlLock.unlock() }
        guard isInterrupted else { return }
        isInterrupted = false
        guard ownsActiveSession else { return }
        stopCaptureGraph()
        drainPlayback()
        replaceGraph()
        do {
            try attachInput(
                mode: activeMode,
                configureAudioSession: reactivateSession,
                preferSpeakerOnBareHandset: false
            )
        } catch where !reactivateSession {
            stopCaptureGraph()
            drainPlayback()
            replaceGraph()
            try attachInput(
                mode: activeMode,
                configureAudioSession: true,
                preferSpeakerOnBareHandset: false
            )
        }
    }
    #endif

    private func stopCaptureGraph() {
        if hasCaptureTap {
            engine.inputNode.removeTap(onBus: 0)
            hasCaptureTap = false
        }
        removePlaybackTap()
        engine.stop()
    }

    private func restartInput(mode: AVAudioSession.Mode, configureAudioSession: Bool = true) throws {
        stopCaptureGraph()
        #if os(watchOS)
        drainPlayback()
        replaceGraph()
        #endif
        try attachInput(mode: mode, configureAudioSession: configureAudioSession)
    }

    private func measure(_ buffer: AVAudioPCMBuffer) {
        var peak: Float = 0
        if let channels = buffer.floatChannelData {
            for channel in 0..<Int(buffer.format.channelCount) {
                for frame in 0..<Int(buffer.frameLength) { peak = max(peak, abs(channels[channel][frame])) }
            }
        }
        let level = Self.level(buffer)
        lock.lock()
        captureLevelValue = level
        stats.buffers += 1
        stats.channels = Int(buffer.format.channelCount)
        stats.sampleRate = buffer.format.sampleRate
        stats.peak = max(stats.peak, peak)
        lock.unlock()
    }

    /// Facts for the log and for an honest silence message: where the signal was lost, never audio or text.
    var captureSummary: String {
        lock.lock()
        let value = stats
        let mode = activeMode
        let recovered = silenceRecovered
        lock.unlock()
        return "mode=\(mode.rawValue) voice_processing=\(value.voiceProcessing) buffers=\(value.buffers) input_channels=\(value.channels) input_rate=\(Int(value.sampleRate)) input_peak=\(String(format: "%.5f", value.peak)) recovered=\(recovered)"
    }

    private func sessionDescription(inputFormat: AVAudioFormat) -> String {
        let session = AVAudioSession.sharedInstance()
        let inputs = session.currentRoute.inputs.map { "\($0.portType.rawValue)" }.joined(separator: ",")
        let outputs = session.currentRoute.outputs.map { $0.portType.rawValue }.joined(separator: ",")
        let permission = AVAudioApplication.shared.recordPermission
        return "category=\(session.category.rawValue) mode=\(session.mode.rawValue) input_available=\(session.isInputAvailable) route_inputs=[\(inputs)] route_outputs=[\(outputs)] output_volume=\(session.outputVolume) voice_processing=\(engine.inputNode.isVoiceProcessingEnabled) hw_rate=\(Int(session.sampleRate)) format_channels=\(inputFormat.channelCount) format_rate=\(Int(inputFormat.sampleRate)) permission=\(permission.rawValue)"
    }

    private func scheduleSilenceCheck(alternate: AVAudioSession.Mode, token: WatchCaptureGeneration.Token) {
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 2.5) { [weak self] in
            self?.recoverIfSilent(alternate: alternate, token: token)
        }
    }

    private func recoverIfSilent(alternate: AVAudioSession.Mode, token: WatchCaptureGeneration.Token) {
        controlLock.lock()
        defer { controlLock.unlock() }
        // A stop or a newer capture owns the engine now; this check belongs to a capture that no longer exists.
        guard generation.isCurrent(token) else { return }
        lock.lock()
        let live = captureContinuation != nil
        let silent = stats.peak < 0.000_001
        let processedSilence = stats.buffers > 0 && stats.voiceProcessing
        let already = silenceRecovered
        lock.unlock()
        guard live, hasCaptureTap, silent, !processedSilence, !already, activeMode != alternate else { return }
        log.error("Microphone delivered no signal in mode \(self.activeMode.rawValue, privacy: .public): \(self.captureSummary, privacy: .public). Restarting in \(alternate.rawValue, privacy: .public)")
        lock.lock(); silenceRecovered = true; lock.unlock()
        do { try restartInput(mode: alternate) }
        catch {
            log.error("Microphone restart failed: \(String(describing: error), privacy: .public)")
            generation.end()
            lock.lock()
            captureContinuation?.finish()
            captureContinuation = nil
            lock.unlock()
        }
    }

    var didDropCapture: Bool {
        lock.lock()
        defer { lock.unlock() }
        return captureDropped
    }

    var droppedCaptureChunks: Int {
        lock.lock()
        defer { lock.unlock() }
        return captureDropCount
    }

    func setPlaybackFinishedHandler(activityChanged: (@Sendable () -> Void)? = nil, _ handler: @escaping @Sendable (String, Bool) -> Void) {
        lock.lock()
        playbackActivityChanged = activityChanged
        playbackFinished = handler
        lock.unlock()
    }

    func enqueuePlayback(_ base64: String, responseID: String?) throws {
        #if os(watchOS)
        controlLock.lock()
        defer { controlLock.unlock() }
        #endif
        guard engine.isRunning else { return }
        let bytes = try VoiceAudioCodec.decodePCM16(base64)
        let frameCount = AVAudioFrameCount(bytes.count / MemoryLayout<Int16>.size)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: frameCount),
              let channel = buffer.floatChannelData?[0] else {
            throw VoiceAudioEngineError.playbackUnavailable
        }
        buffer.frameLength = frameCount
        var peak: UInt16 = 0
        for frame in 0..<Int(frameCount) {
            let offset = frame * 2
            let sample = UInt16(bytes[offset]) | UInt16(bytes[offset + 1]) << 8
            let pcm = Int16(bitPattern: sample)
            peak = max(peak, pcm.magnitude)
            channel[frame] = Float(pcm) / Float(Int16.max)
        }
        lock.lock()
        let epoch = playbackEpoch
        // Ignore digital silence and near-silent PCM below about -60 dBFS for the Speaking indicator.
        let sequence = responseID.map { responseID in
            let sequence = playbackLedger.bufferScheduled(responseID: responseID, containsSpeech: peak > 32)
            queuedBuffers[sequence] = buffer
            return sequence
        }
        lock.unlock()
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            if let sequence { self?.bufferPlayed(sequence, epoch: epoch) }
        }
        if !player.isPlaying { player.play() }
    }

    func finishPlayback(responseID: String?) {
        guard let responseID else { return }
        lock.lock()
        let receipt = playbackLedger.responseFinished(responseID: responseID)
        let handler = playbackFinished
        lock.unlock()
        if let receipt { handler?(receipt.responseID, receipt.audible) }
    }

    /// Silences everything queued. Each response it held is reported as over, so a response that had finished
    /// but was still draining does not keep the session on Speaking.
    func stopPlayback() {
        #if os(watchOS)
        controlLock.lock()
        defer { controlLock.unlock() }
        #endif
        drainPlayback()
    }

    /// Silences only these responses. Every other response keeps playing in order, so an answer that already
    /// started is not cut. A response with nothing left to play is reported as over, like a stopped player.
    func retirePlayback(responseIDs: Set<String>) {
        #if os(watchOS)
        controlLock.lock()
        defer { controlLock.unlock() }
        #endif
        guard !responseIDs.isEmpty else { return }
        lock.lock()
        let wasPlayingSpeech = playbackLedger.isPlayingSpeech
        let retirement = playbackLedger.retire(responseIDs: responseIDs)
        guard retirement.removedAudio else {
            let handler = playbackFinished
            lock.unlock()
            for receipt in retirement.receipts { handler?(receipt.responseID, receipt.audible) }
            return
        }
        playbackEpoch += 1
        let epoch = playbackEpoch
        let kept = retirement.keptSequences.compactMap { sequence in
            queuedBuffers[sequence].map { (sequence, $0) }
        }
        queuedBuffers = Dictionary(uniqueKeysWithValues: kept)
        lock.unlock()
        if hasPlaybackGraph {
            player.stop()
            // A kept buffer that was partly played restarts from its beginning; the gap is one short chunk.
            for (sequence, buffer) in kept {
                player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                    self?.bufferPlayed(sequence, epoch: epoch)
                }
            }
            if !kept.isEmpty { player.play() }
        }
        lock.lock()
        let changed = wasPlayingSpeech != playbackLedger.isPlayingSpeech ? playbackActivityChanged : nil
        let handler = playbackFinished
        lock.unlock()
        changed?()
        for receipt in retirement.receipts { handler?(receipt.responseID, receipt.audible) }
    }

    private func drainPlayback() {
        if hasPlaybackGraph { player.stop() }
        lock.lock()
        playbackEpoch += 1
        queuedBuffers.removeAll()
        let changed = playbackLedger.isPlayingSpeech ? playbackActivityChanged : nil
        let receipts = playbackLedger.playbackStopped()
        let handler = playbackFinished
        lock.unlock()
        changed?()
        for receipt in receipts { handler?(receipt.responseID, receipt.audible) }
    }

    func stop() {
        controlLock.lock()
        defer { controlLock.unlock() }
        isInterrupted = false
        generation.end()
        stopCaptureGraph()
        if hasPlaybackGraph { player.stop() }
        lock.lock()
        captureContinuation?.finish()
        captureContinuation = nil
        _ = playbackLedger.playbackStopped()
        playbackEpoch += 1
        queuedBuffers.removeAll()
        playbackFinished = nil
        playbackActivityChanged = nil
        converter = nil
        lock.unlock()
        if ownsActiveSession {
            try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
            ownsActiveSession = false
        }
        #if os(watchOS)
        replaceGraph()
        #endif
    }

    private func configureSession(mode: AVAudioSession.Mode) throws {
        let session = AVAudioSession.sharedInstance()
        #if os(watchOS)
        try session.setCategory(.playAndRecord, mode: mode)
        #else
        try session.setCategory(.playAndRecord, mode: mode, options: [.allowBluetoothHFP])
        #endif
        try session.setActive(true)
        ownsActiveSession = true
    }

    // Hardware formats can change after the engine starts (route or voice-processing changes); convert from the buffer's real format.
    private func captureConverter(for format: AVAudioFormat) -> AVAudioConverter? {
        lock.lock()
        defer { lock.unlock() }
        guard captureContinuation != nil else { return nil }
        if let converter, converter.inputFormat == format { return converter }
        converter = AVAudioConverter(from: format, to: targetFormat)
        return converter
    }

    /// watchOS: fold several microphone channels to mono explicitly (see `WatchMonoMixer`).
    private func monoMixed(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer {
        #if os(watchOS)
        guard input.format.channelCount > 1, !input.format.isInterleaved,
              input.format.commonFormat == .pcmFormatFloat32, let source = input.floatChannelData else { return input }
        if monoFormat?.sampleRate != input.format.sampleRate {
            monoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: input.format.sampleRate, channels: 1, interleaved: false)
            monoScratch = nil
        }
        guard let monoFormat else { return input }
        if monoScratch == nil || monoScratch!.frameCapacity < input.frameLength {
            monoScratch = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: max(input.frameCapacity, input.frameLength))
        }
        guard let scratch = monoScratch, let destination = scratch.floatChannelData?[0] else { return input }
        let channels = (0..<Int(input.format.channelCount)).map { UnsafePointer(source[$0]) }
        WatchMonoMixer.mix(channels: channels, frames: Int(input.frameLength), into: destination)
        scratch.frameLength = input.frameLength
        return scratch
        #else
        return input
        #endif
    }

    private func convert(_ capture: AVAudioPCMBuffer) -> Data? {
        let input = monoMixed(capture)
        guard let converter = captureConverter(for: input.format),
              let output = AVAudioPCMBuffer(
                pcmFormat: targetFormat,
                frameCapacity: AVAudioFrameCount(
                    ceil(Double(input.frameLength) * Double(VoiceAudioFormat.sampleRate) / input.format.sampleRate) + 1
                )
              ),
              let samples = output.floatChannelData?[0] else {
            return nil
        }
        var suppliedInput = false
        var conversionError: NSError?
        let status = converter.convert(to: output, error: &conversionError) { _, inputStatus in
            guard !suppliedInput else {
                inputStatus.pointee = .noDataNow
                return nil
            }
            suppliedInput = true
            inputStatus.pointee = .haveData
            return input
        }
        guard status != .error, output.frameLength > 0 else { return nil }
        var data = Data()
        data.reserveCapacity(Int(output.frameLength) * MemoryLayout<Int16>.size)
        for frame in 0..<Int(output.frameLength) {
            let clamped = max(-1, min(1, samples[frame]))
            let sample = Int16(clamped * Float(Int16.max))
            let littleEndian = UInt16(bitPattern: sample).littleEndian
            data.append(UInt8(truncatingIfNeeded: littleEndian))
            data.append(UInt8(truncatingIfNeeded: littleEndian >> 8))
        }
        return data
    }

    private func bufferPlayed(_ sequence: Int, epoch: Int) {
        lock.lock()
        guard epoch == playbackEpoch else {
            lock.unlock()
            return
        }
        for played in queuedBuffers.keys where played <= sequence { queuedBuffers.removeValue(forKey: played) }
        let wasPlayingSpeech = playbackLedger.isPlayingSpeech
        let receipts = playbackLedger.bufferPlayed(sequence)
        let changed = wasPlayingSpeech != playbackLedger.isPlayingSpeech ? playbackActivityChanged : nil
        let handler = playbackFinished
        lock.unlock()
        changed?()
        for receipt in receipts { handler?(receipt.responseID, receipt.audible) }
    }
}

enum VoiceAudioEngineError: Error {
    case captureUnavailable
    case playbackUnavailable
}
