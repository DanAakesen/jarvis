import AVFoundation
import CoreGraphics
import CoreImage
import CoreVideo
import Foundation
import ImageIO
import JarvisCore
import QuartzCore

/// Last camera and zoom Dan chose; kept in memory for the app session only.
private let cameraChoiceLock = NSLock()
nonisolated(unsafe) private var rememberedPosition: AVCaptureDevice.Position = .back
nonisolated(unsafe) private var rememberedZoom = 1.0

final class VoiceCameraCapture: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, AVCapturePhotoCaptureDelegate, @unchecked Sendable {
    let session = AVCaptureSession()

    private let queue = DispatchQueue(label: "com.danaakesen.jarvis.voice-camera")
    // Used only by captureOutput on the serial camera queue. Creating a Metal
    // context during the placeholder camera's init stalls ordinary Chat navigation.
    private lazy var context = CIContext()
    private let output = AVCaptureVideoDataOutput()
    private let stillPhotoOutput = AVCapturePhotoOutput()
    private let lock = NSLock()
    private var latestJPEG: Data?
    private var photoContinuation: CheckedContinuation<Data, any Error>?
    private var lastCapturedAt: CFTimeInterval = 0

    static func requestAccess() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            return true
        case .notDetermined:
            return await withCheckedContinuation { continuation in
                AVCaptureDevice.requestAccess(for: .video) { continuation.resume(returning: $0) }
            }
        case .denied, .restricted:
            return false
        @unknown default:
            return false
        }
    }

    static var rememberedChoice: (position: AVCaptureDevice.Position, zoom: Double) {
        cameraChoiceLock.lock()
        defer { cameraChoiceLock.unlock() }
        return (rememberedPosition, rememberedZoom)
    }

    private static func remember(position: AVCaptureDevice.Position, zoom: Double) {
        cameraChoiceLock.lock()
        defer { cameraChoiceLock.unlock() }
        rememberedPosition = position
        rememberedZoom = zoom
    }

    static func hasCamera(position: AVCaptureDevice.Position) -> Bool {
        !CameraDevice.devices(on: position).isEmpty
    }

    private var device: AVCaptureDevice? { (session.inputs.first as? AVCaptureDeviceInput)?.device }

    /// Flash used for still photos (auto, on or off); remembered for the session.
    var flashMode: AVCaptureDevice.FlashMode {
        get { lock.lock(); defer { lock.unlock() }; return storedFlashMode }
        set { lock.lock(); storedFlashMode = newValue; lock.unlock() }
    }
    private var storedFlashMode: AVCaptureDevice.FlashMode = .auto

    var hasFlash: Bool { device?.hasFlash == true }
    var hasTorch: Bool { device?.hasTorch == true }

    /// Whether the active camera's light is on right now.
    var isTorchLit: Bool { device?.torchMode == .on }

    /// Continuous light for the live video preview.
    func setTorch(_ on: Bool) {
        queue.sync {
            guard let device, device.hasTorch else { return }
            do {
                try device.lockForConfiguration()
                device.torchMode = on ? .on : .off
                device.unlockForConfiguration()
            } catch {}
        }
    }

    private(set) var position: AVCaptureDevice.Position = .back

    /// Called on the main queue when the system pauses the camera (a call, another app) and when it comes back.
    var onInterruption: (@Sendable (Bool) -> Void)? {
        get { lock.lock(); defer { lock.unlock() }; return storedInterruptionHandler }
        set { lock.lock(); storedInterruptionHandler = newValue; lock.unlock() }
    }
    private var storedInterruptionHandler: (@Sendable (Bool) -> Void)?
    private var interruptionObservers: [any NSObjectProtocol] = []

    /// The zoom choices of the active camera and what it frames now, which the preview, the photo and the shared
    /// frames all come from.
    var framing: CameraFraming? { queue.sync { currentFraming } }

    private var currentFraming: CameraFraming? {
        device.map { CameraDevice.framing(of: $0, requested: gate.requested) }
    }

    /// False only when no camera could be opened or put back, so nothing is captured at all.
    var hasInput: Bool { queue.sync { device != nil } }

    /// Posted on the main queue, with the capture as object, when the framing changes without Dan's own choice.
    static let framingDidChange = Notification.Name("JarvisCameraFramingDidChange")

    // Read and changed on the camera queue only.
    private var gate = CameraZoomGate()
    private var reportedFraming: CameraFraming?

    func setZoom(_ zoom: Double) {
        queue.sync {
            guard let device else { return }
            // A choice is one the camera offers now; what it can frame later never rewrites it.
            let chosen = CameraDevice.range(of: device).clamped(zoom)
            gate.request(chosen)
            Self.remember(position: position, zoom: chosen)
            applyZoom()
            discardFrame()
        }
    }

    /// Focuses and meters on a point given in the device's own 0...1 space (see `captureDevicePointConverted`). False
    /// when this camera cannot.
    @discardableResult
    func focus(atDevicePoint point: CGPoint) -> Bool {
        queue.sync { device.map { CameraDevice.focus($0, at: point) } ?? false }
    }

    /// On the camera queue. No frame is kept and no photo taken until the camera holds the chosen zoom.
    private func applyZoom() {
        guard let device else { return }
        let factor = CameraDevice.setZoom(gate.requested, on: device)
        // Before the session runs, no earlier frame can be on its way.
        gate.applied(factor: factor, at: session.isRunning ? CameraDevice.now(of: session) : 0)
    }

    private func reapplyZoom() {
        applyZoom()
        let framing = currentFraming
        guard framing != reportedFraming else { return }
        reportedFraming = framing
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            NotificationCenter.default.post(name: Self.framingDidChange, object: self)
        }
    }

    private var framesChosenZoom: Bool {
        device.map { gate.holds(factor: $0.videoZoomFactor) } ?? false
    }

    /// The first camera on `position` the session accepts; never one facing the other way.
    private func openInput(on position: AVCaptureDevice.Position) -> AVCaptureDeviceInput? {
        CameraOpening.first(on: position, devices: CameraDevice.devices(on:)) { device -> AVCaptureDeviceInput? in
            guard let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else { return nil }
            return input
        }
    }

    /// On the camera queue: the kept frame shows the earlier framing, so the next one is taken at once.
    private func discardFrame() {
        lastCapturedAt = 0
        lock.lock()
        latestJPEG = nil
        lock.unlock()
    }

    private func observeInterruptions() {
        let center = NotificationCenter.default
        let report: @Sendable (Bool) -> Void = { [weak self] interrupted in
            self?.queue.async {
                if interrupted {
                    self?.gate.hold()
                    self?.discardFrame()
                } else {
                    self?.reapplyZoom()
                }
            }
            self?.onInterruption?(interrupted)
        }
        interruptionObservers = [
            center.addObserver(
                forName: AVCaptureSession.wasInterruptedNotification, object: session, queue: .main
            ) { _ in report(true) },
            center.addObserver(
                forName: AVCaptureSession.interruptionEndedNotification, object: session, queue: .main
            ) { _ in report(false) },
        ]
    }

    private func stopObservingInterruptions() {
        interruptionObservers.forEach { NotificationCenter.default.removeObserver($0) }
        interruptionObservers = []
    }

    static var isAuthorized: Bool {
        AVCaptureDevice.authorizationStatus(for: .video) == .authorized
    }

    func start() throws {
        var result: Result<Void, any Error> = .success(())
        queue.sync {
            session.beginConfiguration()
            do {
                session.sessionPreset = .high
                let choice = Self.rememberedChoice
                guard let input = openInput(on: choice.position),
                      session.canAddOutput(output),
                      session.canAddOutput(stillPhotoOutput) else {
                    throw VoiceCameraError.unavailable
                }
                position = choice.position
                session.addInput(input)
                output.videoSettings = [
                    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                ]
                output.alwaysDiscardsLateVideoFrames = true
                output.setSampleBufferDelegate(self, queue: queue)
                session.addOutput(output)
                session.addOutput(stillPhotoOutput)
                session.commitConfiguration()
                // Set once the preset has chosen the format, and before the first frame.
                gate.request(choice.zoom)
                applyZoom()
                CameraDevice.resetFocus(input.device)
                session.startRunning()
            } catch {
                session.commitConfiguration()
                result = .failure(error)
            }
        }
        try result.get()
        stopObservingInterruptions()
        observeInterruptions()
    }

    /// Swaps to the other camera without restarting the session, at 1×, and remembers the choice. Only a camera on the
    /// side asked for is ever used; when none opens, the old one is put back with its zoom (see `hasInput`).
    func select(position newPosition: AVCaptureDevice.Position) throws {
        var result: Result<Void, any Error> = .success(())
        queue.sync {
            session.beginConfiguration()
            let old = device
            let previous = session.inputs
            previous.forEach { session.removeInput($0) }
            guard let input = openInput(on: newPosition) else {
                previous.forEach { if session.canAddInput($0) { session.addInput($0) } }
                session.commitConfiguration()
                // Putting the camera back can reset its zoom.
                gate.hold()
                applyZoom()
                discardFrame()
                result = .failure(VoiceCameraError.unavailable)
                return
            }
            if let old, old.hasTorch, (try? old.lockForConfiguration()) != nil {
                old.torchMode = .off
                old.unlockForConfiguration()
            }
            session.addInput(input)
            session.commitConfiguration()
            position = newPosition
            gate.request(1)
            Self.remember(position: newPosition, zoom: 1)
            applyZoom()
            CameraDevice.resetFocus(input.device)
            discardFrame()
        }
        try result.get()
    }

    func stop() {
        stopObservingInterruptions()
        queue.async { [session, output] in
            if let device = (session.inputs.first as? AVCaptureDeviceInput)?.device, device.hasTorch,
               device.torchMode == .on, (try? device.lockForConfiguration()) != nil {
                device.torchMode = .off
                device.unlockForConfiguration()
            }
            output.setSampleBufferDelegate(nil, queue: nil)
            if session.isRunning { session.stopRunning() }
            session.inputs.forEach { session.removeInput($0) }
            session.outputs.forEach { session.removeOutput($0) }
            self.lock.lock()
            self.latestJPEG = nil
            let continuation = self.photoContinuation
            self.photoContinuation = nil
            self.lock.unlock()
            continuation?.resume(throwing: CancellationError())
        }
    }

    func latestFrame() -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return latestJPEG
    }

    func captureStillPhoto() async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard self.session.isRunning else {
                    continuation.resume(throwing: VoiceCameraError.unavailable)
                    return
                }
                // A photo is only taken at the chosen framing, never at a wider one.
                if !self.framesChosenZoom { self.reapplyZoom() }
                guard self.framesChosenZoom else {
                    continuation.resume(throwing: VoiceCameraError.unavailable)
                    return
                }
                self.lock.lock()
                guard self.photoContinuation == nil else {
                    self.lock.unlock()
                    continuation.resume(throwing: VoiceCameraError.unavailable)
                    return
                }
                self.photoContinuation = continuation
                self.lock.unlock()
                let settings = AVCapturePhotoSettings(format: [AVVideoCodecKey: AVVideoCodecType.jpeg])
                if self.stillPhotoOutput.supportedFlashModes.contains(self.flashMode) {
                    settings.flashMode = self.flashMode
                }
                self.stillPhotoOutput.capturePhoto(with: settings, delegate: self)
            }
        }
    }

    func photoOutput(
        _ output: AVCapturePhotoOutput,
        didFinishProcessingPhoto photo: AVCapturePhoto,
        error: (any Error)?
    ) {
        lock.lock()
        let continuation = photoContinuation
        photoContinuation = nil
        lock.unlock()
        guard let continuation else { return }
        if let error {
            continuation.resume(throwing: error)
        } else if let data = photo.fileDataRepresentation() {
            continuation.resume(returning: data)
        } else {
            continuation.resume(throwing: VoiceCameraError.unavailable)
        }
    }

    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        guard let device else { return }
        let time = CameraDevice.nanoseconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
        guard gate.admits(factor: device.videoZoomFactor, at: time) else {
            if gate.isHeld { reapplyZoom() }
            return
        }
        guard CACurrentMediaTime() - lastCapturedAt >= VoiceScreenShareContract.frameInterval,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }
        lastCapturedAt = CACurrentMediaTime()
        let image = CIImage(cvPixelBuffer: pixelBuffer)
        let scale = min(
            1,
            VoiceScreenShareContract.maximumFrameWidth / image.extent.width,
            VoiceScreenShareContract.maximumFrameHeight / image.extent.height
        )
        let scaledImage = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        guard let jpeg = context.jpegRepresentation(
            of: scaledImage,
            colorSpace: CGColorSpaceCreateDeviceRGB(),
            options: [
                CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String):
                    VoiceScreenShareContract.jpegQuality
            ]
        ),
              jpeg.count <= VoiceScreenShareContract.maximumFrameBytes else {
            return
        }
        lock.lock()
        latestJPEG = jpeg
        lock.unlock()
    }
}

enum VoiceCameraError: Error {
    case unavailable
}
