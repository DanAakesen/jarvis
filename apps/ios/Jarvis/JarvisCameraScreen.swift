import AVFoundation
import ImageIO
import JarvisCore
import SwiftUI
import UIKit

// ScreenPhoneCamera: Jarvis' own full-screen camera for taking one picture. It is self-contained: it asks for the
// camera, starts and stops it, and hands the finished picture to `onUse`. From Chat the picture lands in the
// composer; from Voice it becomes a window in front of the orb.

// MARK: - Pictures

/// Decoding and sizing of still pictures with ImageIO, so a 12-megapixel photo is never held at full size on screen.
enum JarvisPhotoEncoder {
    private static let displayMaximumPixel = 2_400
    private static let minimumQuality: CGFloat = 0.2
    private static let qualityStep: CGFloat = 0.1

    /// The picture, turned upright and brought down for showing on screen.
    static func displayImage(from data: Data) -> UIImage? {
        guard let image = thumbnail(from: data, maximumPixel: displayMaximumPixel) else { return nil }
        return UIImage(cgImage: image)
    }

    /// The picture as the voice upload accepts it: upright, at most 1280 x 720, JPEG, and within the byte limit.
    static func voiceFrame(from data: Data) -> Data? {
        let longSide = Int(VoiceScreenShareContract.maximumFrameWidth)
        guard let image = thumbnail(from: data, maximumPixel: longSide) else { return nil }
        var quality = VoiceScreenShareContract.jpegQuality
        while quality >= minimumQuality {
            if let jpeg = UIImage(cgImage: image).jpegData(compressionQuality: quality),
               jpeg.count <= VoiceScreenShareContract.maximumFrameBytes {
                return jpeg
            }
            quality -= qualityStep
        }
        return nil
    }

    private static func thumbnail(from data: Data, maximumPixel: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maximumPixel,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}

/// A neutral drawn picture for the simulator, which has no camera. Used only by the launch-argument fixtures.
enum JarvisStandInPicture {
    private static let pixelSize = CGSize(width: 720, height: 960)
    private static let jpegQuality: CGFloat = 0.8

    /// Five zoom choices (.5, 1, 2, 3 and 5), as a phone with a 3× telephoto offers.
    static let framing = CameraFraming(
        range: CameraZoom(minimumFactor: 1, maximumFactor: 100, multiplier: 0.5, switchOverFactors: [2, 6]), zoom: 1)

    static let image: UIImage = {
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        return UIGraphicsImageRenderer(size: pixelSize, format: format).image { context in
            let width = pixelSize.width
            let height = pixelSize.height
            func fill(_ white: CGFloat, _ rect: CGRect) {
                UIColor(white: white, alpha: 1).setFill()
                context.fill(rect)
            }
            fill(0.62, CGRect(x: 0, y: 0, width: width, height: height))
            fill(0.74, CGRect(x: 0, y: 0, width: width, height: height * 0.46))
            fill(0.44, CGRect(x: 0, y: height * 0.62, width: width, height: height * 0.38))
            fill(0.34, CGRect(x: width * 0.12, y: height * 0.42, width: width * 0.3, height: height * 0.3))
            fill(0.5, CGRect(x: width * 0.46, y: height * 0.5, width: width * 0.4, height: height * 0.22))
            UIColor(white: 0.86, alpha: 1).setFill()
            context.cgContext.fillEllipse(in: CGRect(x: width * 0.62, y: height * 0.12, width: width * 0.2, height: width * 0.2))
        }
    }()

    static func jpegData() -> Data? {
        image.jpegData(compressionQuality: jpegQuality)
    }
}

/// A picture that fills the space it is given and is cut off at its edges. The image sits in an overlay, so its
/// own size never widens the layout around it.
struct JarvisFilledPicture: View {
    let image: UIImage

    var body: some View {
        Color.clear
            .overlay {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            }
            .clipped()
            .accessibilityHidden(true)
    }
}

struct JarvisStandInPictureView: View {
    var body: some View {
        JarvisFilledPicture(image: JarvisStandInPicture.image)
    }
}

// MARK: - Model

@MainActor
final class JarvisCameraModel: ObservableObject {
    enum Phase: Equatable {
        case starting, live, captured, notAllowed, unavailable, shotFailed
    }

    @Published private(set) var phase: Phase = .starting
    @Published private(set) var isInterrupted = false
    @Published private(set) var preview: UIImage?
    @Published private(set) var position: AVCaptureDevice.Position = .back
    /// The zoom choices of the running camera and what it frames now; nil until it runs.
    @Published private(set) var framing: CameraFraming?
    @Published private(set) var switchFailed = false
    @Published private(set) var flash: AVCaptureDevice.FlashMode = .auto
    @Published private(set) var hasFlash = false
    @Published private(set) var canSwitch = false
    @Published private(set) var shots = 0
    private(set) var photo: Data?

    private let sharedCapture: VoiceCameraCapture?
    private let sharedInterrupted: Bool
    private var restoreInterruptionHandler: (() -> Void)?
    private var capture: VoiceCameraCapture?
    private var ownsCapture = false
    private var generation = 0
    private var needsRestart = false
    private var isShooting = false
    private var zoomOrigin = 1.0
    private var isFixture = false

    /// `sharedCapture` is the camera Voice already runs; it is reused and left running when the screen closes.
    /// `sharedInterrupted` is whether the system has paused that camera right now.
    init(sharedCapture: VoiceCameraCapture? = nil, sharedInterrupted: Bool = false) {
        self.sharedCapture = sharedCapture
        self.sharedInterrupted = sharedInterrupted
#if targetEnvironment(simulator) && DEBUG
        if let value = ProcessInfo.processInfo.arguments
            .first(where: { $0.hasPrefix("--screenshot-camera=") })?.split(separator: "=").last {
            isFixture = true
            framing = JarvisStandInPicture.framing
            hasFlash = true
            canSwitch = true
            switch value {
            case "shot":
                photo = JarvisStandInPicture.jpegData()
                preview = JarvisStandInPicture.image
                phase = .captured
            case "denied": phase = .notAllowed
            case "unavailable": phase = .unavailable
            case "starting": phase = .starting
            default: phase = .live
            }
        }
#endif
    }

    var session: AVCaptureSession? { capture?.session }

    /// True only in the simulator fixtures, where a drawn picture stands in for the camera.
    var showsStandIn: Bool { isFixture }

    func start() async {
        guard !isFixture, phase != .captured else { return }
        generation += 1
        let current = generation
        if let shared = sharedCapture, shared.session.isRunning, shared.hasInput {
            capture = shared
            ownsCapture = false
            if restoreInterruptionHandler == nil {
                observeInterruptions(of: shared, chained: true)
                isInterrupted = sharedInterrupted
            }
            refresh()
            phase = .live
            return
        }
        phase = .starting
        let allowed = await VoiceCameraCapture.requestAccess()
        guard current == generation else { return }
        guard allowed else {
            phase = .notAllowed
            return
        }
        let next = VoiceCameraCapture()
        do {
            try next.start()
        } catch {
            phase = .unavailable
            return
        }
        capture = next
        ownsCapture = true
        observeInterruptions(of: next, chained: false)
        isInterrupted = false
        refresh()
        phase = .live
    }

    /// Stops the camera this screen started. A camera Voice runs keeps running. The system permission alert also
    /// stops the screen (the scene goes inactive), so a start that is still waiting for the answer is restarted too.
    func stop(restartsLater: Bool = false) {
        generation += 1
        needsRestart = restartsLater && (phase == .live || phase == .starting)
        restoreInterruptionHandler?()
        restoreInterruptionHandler = nil
        isInterrupted = false
        releaseOwnedCapture()
    }

    /// Back in the foreground: restarts a camera that was stopped for the background, and looks again after
    /// Settings when the camera was not allowed.
    func resume() async {
        if needsRestart {
            needsRestart = false
            await start()
        } else if phase == .notAllowed {
            await start()
        }
    }

    func retry() async {
        if phase == .shotFailed, let capture, capture.session.isRunning {
            phase = .live
            return
        }
        releaseOwnedCapture()
        capture = nil
        await start()
    }

    func shoot() async {
        guard phase == .live, !isInterrupted, let capture, !isShooting else { return }
        isShooting = true
        defer { isShooting = false }
        do {
            let data = try await capture.captureStillPhoto()
            guard phase == .live else { return }
            photo = data
            preview = JarvisPhotoEncoder.displayImage(from: data)
            shots += 1
            phase = .captured
            // The camera does not run while the picture is being looked at; Retake starts it again.
            releaseOwnedCapture()
        } catch is CancellationError {
            return
        } catch {
            phase = .shotFailed
        }
    }

    func retake() async {
        photo = nil
        preview = nil
        if let capture, capture.session.isRunning {
            phase = .live
        } else {
            phase = .starting
            await start()
        }
    }

    func switchCamera() {
        guard let capture, phase == .live, !isShooting else { return }
        do {
            try capture.select(position: position == .back ? .front : .back)
            switchFailed = false
            refresh()
        } catch {
            // The old camera is still on unless it could not be put back either.
            guard capture.hasInput else {
                phase = .unavailable
                return
            }
            switchFailed = true
            refresh()
        }
    }

    func selectZoom(_ zoom: Double) {
        guard let capture, phase == .live, !isShooting else { return }
        switchFailed = false
        capture.setZoom(.step(zoom))
        framing = capture.framing
    }

    /// What needs saying over the live picture.
    var notice: String? {
        if let zoom = framing?.unavailable {
            return JarvisVoiceLocalization.string(.cameraZoomUnavailablePhoto, zoom: zoom)
        }
        if let zoom = framing?.stalled {
            return JarvisVoiceLocalization.string(.cameraZoomStalledPhoto, zoom: zoom)
        }
        guard switchFailed else { return nil }
        return JarvisVoiceLocalization.string(position == .back ? .cameraSwitchFailedBack : .cameraSwitchFailedFront)
    }

    func setFlash(_ mode: AVCaptureDevice.FlashMode) {
        capture?.flashMode = mode
        flash = mode
    }

    /// False when the camera cannot focus there, so no ring is drawn.
    func focus(atDevicePoint point: CGPoint) -> Bool {
        switchFailed = false
        return capture?.focus(atDevicePoint: point) ?? false
    }

    func zoom(scale: CGFloat, began: Bool) {
        guard let capture, let current = capture.framing?.chosen else { return }
        if began { zoomOrigin = current }
        capture.setZoom(.pinch(zoomOrigin * Double(scale)))
        framing = capture.framing
    }

    /// The framing changed without a choice here.
    func refreshFraming() {
        guard let capture else { return }
        framing = capture.framing
    }

    private func releaseOwnedCapture() {
        guard ownsCapture else { return }
        capture?.stop()
        capture = nil
        ownsCapture = false
    }

    /// Voice's camera has one interruption handler; the screen chains onto it and puts it back when it stops.
    private func observeInterruptions(of capture: VoiceCameraCapture, chained: Bool) {
        let previous = chained ? capture.onInterruption : nil
        capture.onInterruption = { [weak self] interrupted in
            previous?(interrupted)
            Task { @MainActor in self?.isInterrupted = interrupted }
        }
        if chained {
            restoreInterruptionHandler = { capture.onInterruption = previous }
        }
    }

    private func refresh() {
        guard let capture else { return }
        position = capture.position
        framing = capture.framing
        hasFlash = capture.hasFlash
        flash = capture.flashMode
        canSwitch = VoiceCameraCapture.hasCamera(position: position == .back ? .front : .back)
    }
}

// MARK: - Screen

private enum JarvisCameraMetrics {
    static let sideInset: CGFloat = 20
    static let rowGap: CGFloat = 20
    static let upperRowHeight: CGFloat = 44
    static let flashMenuWidth: CGFloat = 172
    static let flashMenuRowHeight: CGFloat = 44
    static let flashMenuGap: CGFloat = 8
    static let flashMenuRowPadding: CGFloat = 16
    static let flashMenuShadowRadius: CGFloat = 12
    static let flashMenuShadowOpacity = 0.18
    static let upperRowGap: CGFloat = 8
    static let blinkOpacity = 0.7
    static let blinkDuration = 0.12
    static let swipeDistance: CGFloat = 80
    static let pausedDimOpacity = 0.45
    static let menuIcon: CGFloat = 16
}

/// For a host that sends the picture itself and keeps the camera open until the send was accepted. Chat and Voice
/// take the picture and close the screen at once, so they pass none.
struct JarvisCameraDelivery {
    /// A half-height sheet shows the zoom choice and the shutter row. Pulled up to full screen it adds flash.
    var isCompact: Bool
    var isSending: Bool
    var failure: (title: String, message: String)?
    let use: @MainActor (Data) -> Void
    let retake: @MainActor () -> Void
}

struct JarvisCameraScreen: View {
    let onUse: (Data) -> Void
    private var delivery: JarvisCameraDelivery?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var model: JarvisCameraModel
    @State private var flashMenuOpen = false
    @State private var focusMark: JarvisFocusMark?
    @State private var blinkOn = false

    private enum Rows {
        case live, review, problem
    }

    init(sharedCapture: VoiceCameraCapture? = nil, sharedInterrupted: Bool = false, onUse: @escaping (Data) -> Void) {
        self.onUse = onUse
        _model = StateObject(
            wrappedValue: JarvisCameraModel(sharedCapture: sharedCapture, sharedInterrupted: sharedInterrupted)
        )
    }

    init(delivery: JarvisCameraDelivery) {
        self.init(onUse: { _ in })
        self.delivery = delivery
    }

    var body: some View {
        GeometryReader { geometry in
            let insets = geometry.safeAreaInsets
            ZStack {
                picture
                    .ignoresSafeArea()
                blink
                controls(insets: insets)
                if flashMenuOpen {
                    flashLayer(insets: insets)
                }
            }
            .frame(width: geometry.size.width, height: geometry.size.height)
        }
        .background(design.palette.surfaceSunken.ignoresSafeArea()) // design-guard: allow opaqueSurfaceFill — camera ground under live media
        .jarvisMotion(.fast, value: model.phase)
        .task { await model.start() }
        .onReceive(NotificationCenter.default.publisher(for: VoiceCameraCapture.framingDidChange)) { _ in
            model.refreshFraming()
        }
        .onAppear {
#if targetEnvironment(simulator) && DEBUG
            flashMenuOpen = ProcessInfo.processInfo.arguments.contains("--screenshot-camera=flash")
#endif
        }
        .onDisappear { model.stop() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await model.resume() }
            } else {
                model.stop(restartsLater: true)
            }
        }
        .onChange(of: model.shots) { _, _ in
            guard !reduceMotion else { return }
            blinkOn = true
            Task {
                try? await Task.sleep(for: .milliseconds(Int(JarvisCameraMetrics.blinkDuration * 1_000)))
                blinkOn = false
            }
        }
        .onChange(of: model.phase) { _, _ in flashMenuOpen = false }
        .onChange(of: delivery?.isCompact) { _, _ in flashMenuOpen = false }
    }

    // MARK: Picture

    @ViewBuilder
    private var picture: some View {
        switch model.phase {
        case .live:
            livePicture.transition(.opacity)
        case .captured:
            ZStack {
                design.palette.surfaceSunken // design-guard: allow opaqueSurfaceFill — letterbox of a taken photo
                if let image = model.preview {
                    JarvisFilledPicture(image: image)
                }
            }
            .contentShape(Rectangle())
            // In a delivering sheet the swipe belongs to the sheet, which grows and closes itself.
            .gesture(DragGesture(minimumDistance: JarvisCameraMetrics.swipeDistance).onEnded { value in
                if value.translation.height > JarvisCameraMetrics.swipeDistance,
                   abs(value.translation.width) < value.translation.height {
                    dismiss()
                }
            }, including: delivery == nil ? .all : .subviews)
            .transition(.opacity)
        case .starting:
            problemBackdrop(
                systemImage: "camera", title: voice(.cameraStarting), message: nil
            )
        case .notAllowed:
            problemBackdrop(
                systemImage: "video.slash", title: voice(.cameraNotAllowed), message: voice(.cameraNotAllowedBody)
            )
        case .unavailable:
            problemBackdrop(
                systemImage: "video.slash", title: voice(.cameraUnavailableTitle), message: nil
            )
        case .shotFailed:
            problemBackdrop(
                systemImage: "video.slash", title: voice(.cameraShotFailed), message: nil
            )
        }
    }

    private func problemBackdrop(systemImage: String, title: String, message: String?) -> some View {
        ZStack {
            design.palette.surfaceSunken // design-guard: allow opaqueSurfaceFill — camera ground while there is no picture
            JarvisPictureMessage(systemImage: systemImage, title: title, message: message)
        }
        .transition(.opacity)
    }

    @ViewBuilder
    private var livePicture: some View {
        ZStack {
            if let session = model.session {
                VoiceCameraPreview(
                    session: session,
                    onFocus: { devicePoint, viewPoint in
                        if model.focus(atDevicePoint: devicePoint) {
                            focusMark = JarvisFocusMark(point: viewPoint)
                        }
                    },
                    onZoom: { scale, began in model.zoom(scale: scale, began: began) },
                    onSwipeDown: delivery == nil ? { dismiss() } : nil
                )
            } else if model.showsStandIn {
                JarvisStandInPictureView()
            }
        }
        .overlay {
            if model.isInterrupted {
                design.palette.page.opacity(JarvisCameraMetrics.pausedDimOpacity)
                    .overlay {
                        JarvisPictureMessage(systemImage: "pause", title: voice(.videoPaused), message: nil)
                    }
                    .allowsHitTesting(false)
                    .transition(.opacity)
            }
        }
        .overlay {
            if let notice = model.notice, !model.isInterrupted {
                design.palette.page.opacity(JarvisCameraMetrics.pausedDimOpacity)
                    .overlay {
                        JarvisPictureMessage(systemImage: "exclamationmark.triangle", title: notice, message: nil)
                    }
                    .allowsHitTesting(false)
                    .transition(.opacity)
            }
        }
        .jarvisMotion(.fast, value: model.notice)
        .jarvisMotion(.fast, value: model.isInterrupted)
        .jarvisFocusRing($focusMark)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(voice(.cameraFocus))
    }

    private var blink: some View {
        Color.black
            .opacity(blinkOn ? JarvisCameraMetrics.blinkOpacity : 0)
            .jarvisAnimation(.easeOut(duration: JarvisCameraMetrics.blinkDuration), value: blinkOn)
            .ignoresSafeArea()
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    // MARK: Controls

    private var rows: Rows {
        switch model.phase {
        case .captured: .review
        case .notAllowed, .unavailable, .shotFailed: .problem
        case .live, .starting: .live
        }
    }

    private func controls(insets: EdgeInsets) -> some View {
        ZStack(alignment: .bottom) {
            switch rows {
            case .live: liveRows.transition(.opacity)
            case .review: reviewRow.transition(.opacity)
            case .problem: problemRow.transition(.opacity)
            }
        }
        .padding(.horizontal, JarvisCameraMetrics.sideInset)
        .padding(.bottom, bottomPadding(insets: insets))
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .jarvisMotion(.fast, value: rows)
    }

    private func bottomPadding(insets: EdgeInsets) -> CGFloat {
        max(0, VoiceDesign.controlBottom - insets.bottom)
    }

    private var liveRows: some View {
        VStack(spacing: JarvisCameraMetrics.rowGap) {
            // The half-height sheet keeps the zoom beside the shutter; flash waits for full screen.
            if delivery?.isCompact == true {
                if let zoomFraming { zoomSelector(zoomFraming) }
            } else if model.hasFlash || zoomFraming != nil {
                upperRow
            }
            shutterRow
        }
    }

    /// A camera with one framing has a choice to show only while it is paused.
    private var zoomFraming: CameraFraming? {
        model.framing.flatMap { $0.hasZoomChoice ? $0 : nil }
    }

    /// The zoom stays centred when it clears the flash, and moves to the right when it does not.
    private var upperRow: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: JarvisCameraMetrics.upperRowGap) {
                flashButton
                Spacer(minLength: 0)
                if let zoomFraming {
                    zoomSelector(zoomFraming)
                    Spacer(minLength: 0)
                    flashButton.hidden()
                }
            }
            HStack(spacing: JarvisCameraMetrics.upperRowGap) {
                // Flash keeps its width; the zoom choices scroll in what is left.
                flashButton.fixedSize()
                Spacer(minLength: 0)
                if let zoomFraming { zoomSelector(zoomFraming) }
            }
        }
        .frame(height: JarvisCameraMetrics.upperRowHeight)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    @ViewBuilder
    private var flashButton: some View {
        if model.hasFlash {
            JarvisPicturePillButton(
                title: flashTitle(model.flash),
                systemImage: model.flash == .off ? "bolt.slash.fill" : "bolt.fill",
                isLit: model.flash == .on,
                identifier: "camera.flash",
                isCompact: true,
                accessibilityTitle: voice(.cameraFlash) + ", " + flashTitle(model.flash)
            ) { flashMenuOpen.toggle() }
        }
    }

    private func zoomSelector(_ framing: CameraFraming) -> some View {
        JarvisZoomSelector(framing: framing) { model.selectZoom($0) }
    }

    private var shutterRow: some View {
        ZStack {
            HStack {
                JarvisPicturePillButton(
                    title: voice(.cameraCancel), identifier: "camera.cancel"
                ) { dismiss() }
                Spacer(minLength: 0)
            }
            JarvisCameraShutter(
                title: JarvisVoiceLocalization.string(.takePhoto),
                identifier: "camera.shutter",
                isEnabled: model.phase == .live && !model.isInterrupted && model.framing?.isPaused != true
            ) { Task { await model.shoot() } }
            HStack {
                Spacer(minLength: 0)
                JarvisPictureRoundButton(
                    title: voice(.cameraSwitch),
                    systemImage: "arrow.triangle.2.circlepath.camera",
                    identifier: "camera.switch",
                    isEnabled: model.phase == .live && model.canSwitch
                ) { model.switchCamera() }
            }
        }
        .frame(height: JarvisPictureMetrics.shutterDiameter)
    }

    private var reviewRow: some View {
        let isSending = delivery?.isSending == true
        return VStack(spacing: JarvisCameraMetrics.rowGap) {
            if let failure = delivery?.failure {
                JarvisFailureNotice(title: failure.title, message: failure.message)
                    .jarvisPictureGround(RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous))
            }
            HStack(spacing: VoiceDesign.controlGap) {
                JarvisPicturePillButton(
                    title: voice(.cameraRetake), identifier: "camera.retake", isWide: true, isEnabled: !isSending
                ) {
                    delivery?.retake()
                    Task { await model.retake() }
                }
                JarvisPicturePillButton(
                    title: voice(isSending ? .attachSending : .cameraUsePhoto),
                    systemImage: isSending ? nil : "checkmark", emphasis: .primary,
                    identifier: "camera.use", isWide: true, isEnabled: !isSending
                ) {
                    guard let photo = model.photo else { return }
                    if let delivery {
                        delivery.use(photo)
                    } else {
                        onUse(photo)
                        dismiss()
                    }
                }
            }
        }
    }

    private var problemRow: some View {
        HStack(spacing: VoiceDesign.controlGap) {
            JarvisPicturePillButton(
                title: voice(.cameraCancel), identifier: "camera.cancel", isWide: true
            ) { dismiss() }
            if model.phase == .notAllowed {
                JarvisPicturePillButton(
                    title: voice(.openSettings), emphasis: .primary, identifier: "camera.settings", isWide: true
                ) { openSettings() }
            } else {
                JarvisPicturePillButton(
                    title: voice(.cameraTryAgain), emphasis: .primary, identifier: "camera.retry", isWide: true
                ) { Task { await model.retry() } }
            }
        }
    }

    // MARK: Flash menu

    private func flashLayer(insets: EdgeInsets) -> some View {
        let lift = bottomPadding(insets: insets) + JarvisPictureMetrics.shutterDiameter
            + JarvisCameraMetrics.rowGap + JarvisCameraMetrics.upperRowHeight + JarvisCameraMetrics.flashMenuGap
        return ZStack(alignment: .bottomLeading) {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture { flashMenuOpen = false }
                .accessibilityHidden(true)
            flashMenu
                .padding(.leading, JarvisCameraMetrics.sideInset)
                .padding(.bottom, lift)
                .transition(.opacity)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
    }

    private var flashMenu: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        return VStack(spacing: 0) {
            ForEach([AVCaptureDevice.FlashMode.auto, .on, .off], id: \.rawValue) { mode in
                Button {
                    model.setFlash(mode)
                    flashMenuOpen = false
                } label: {
                    HStack {
                        Text(flashTitle(mode))
                            .font(JarvisFont.font(size: JarvisPictureMetrics.labelSize))
                            .foregroundStyle(design.palette.ink)
                        Spacer(minLength: 0)
                        if model.flash == mode {
                            JarvisIcon(.checkmark)
                                .font(JarvisFont.font(size: JarvisCameraMetrics.menuIcon, weight: .semibold))
                                .foregroundStyle(design.palette.accentInk)
                        }
                    }
                    .padding(.horizontal, JarvisCameraMetrics.flashMenuRowPadding)
                    .frame(height: JarvisCameraMetrics.flashMenuRowHeight)
                    .contentShape(Rectangle())
                }
                .buttonStyle(JarvisPressableRowButtonStyle())
                .accessibilityAddTraits(model.flash == mode ? .isSelected : [])
            }
        }
        .frame(width: JarvisCameraMetrics.flashMenuWidth)
        .background(design.palette.surfaceRaised, in: shape) // design-guard: allow opaqueSurfaceFill — menu over live camera; a backdrop crop would cut a hole in the picture
        .overlay { shape.strokeBorder(design.palette.lineStrong, lineWidth: JarvisPictureMetrics.ringWidth) }
        .shadow(color: Color.black.opacity(JarvisCameraMetrics.flashMenuShadowOpacity),
                radius: JarvisCameraMetrics.flashMenuShadowRadius)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(voice(.cameraFlash))
    }

    // MARK: Text

    private func voice(_ key: JarvisVoiceLocalizationKey) -> String {
        JarvisVoiceLocalization.string(key)
    }

    private func flashTitle(_ mode: AVCaptureDevice.FlashMode) -> String {
        switch mode {
        case .on: voice(.cameraFlashOn)
        case .off: voice(.cameraFlashOff)
        default: voice(.cameraFlashAuto)
        }
    }

    private func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) {
            UIApplication.shared.open(url)
        }
    }
}
