#if os(iOS)
import AVFoundation
#endif
import Foundation

/// The zoom one camera can frame on its active format, in the × the Camera app shows (0.5 is the ultra-wide lens).
public struct CameraZoom: Equatable, Sendable {
    public struct Step: Equatable, Sendable {
        public let zoom: Double
        /// A lens's own framing; otherwise the picture is cropped from a wider lens.
        public let isLens: Bool
    }

    private static let offered = [0.5, 1, 2, 5]
    /// A crop is offered up to this many times the longest lens below it. Further is pinch only.
    private static let largestCrop = 2.5
    /// Pinching stops here, or at twice the longest lens.
    private static let pinchLimit = 6.0
    fileprivate static let tolerance = 0.01

    public let minimum: Double
    public let maximum: Double
    private let multiplier: Double
    public let steps: [Step]

    /// The factors are the device's own `videoZoomFactor`: its range, where each further lens takes over, and what
    /// turns a factor into the shown ×.
    public init(minimumFactor: Double, maximumFactor: Double, multiplier: Double, switchOverFactors: [Double]) {
        let scale = multiplier.isFinite && multiplier > 0 ? multiplier : 1
        let low = minimumFactor * scale
        let high = max(low, maximumFactor * scale)
        let lenses = ([1] + switchOverFactors).map { $0 * scale }
            .filter { $0 >= low - Self.tolerance && $0 <= high + Self.tolerance }
        let top = max(low, min(high, max(Self.pinchLimit, 2 * (lenses.max() ?? 1))))
        let crops = Self.offered.filter { zoom in
            guard zoom >= low - Self.tolerance, zoom <= top + Self.tolerance,
                  let lens = lenses.filter({ $0 <= zoom + Self.tolerance }).max() else { return false }
            return zoom / lens <= Self.largestCrop + Self.tolerance
        }
        self.multiplier = scale
        minimum = low
        maximum = top
        let cropped = crops.filter { crop in !lenses.contains { abs($0 - crop) < Self.tolerance } }
        steps = (lenses.map { Step(zoom: $0, isLens: true) } + cropped.map { Step(zoom: $0, isLens: false) })
            .sorted { $0.zoom < $1.zoom }
    }

    public func clamped(_ zoom: Double) -> Double {
        zoom.isFinite ? min(max(zoom, minimum), maximum) : 1
    }

    /// Whether the camera can frame `zoom` now.
    public func offers(_ zoom: Double) -> Bool {
        zoom >= minimum - Self.tolerance && zoom <= maximum + Self.tolerance
    }

    /// The device factor that frames `zoom`, or nil when this camera cannot: another framing is never put in its place.
    public func factor(for zoom: Double) -> Double? { offers(zoom) ? clamped(zoom) / multiplier : nil }

    public func zoom(forFactor factor: Double) -> Double { factor * multiplier }

    /// The choice the current zoom belongs to: the last one it has reached, by the value the label shows.
    public func selectedStep(at zoom: Double) -> Step? {
        let shown = Self.tenths(zoom)
        return steps.last { Self.tenths($0.zoom) <= shown } ?? steps.first
    }

    /// The next choice up, and the first one again after the last.
    public func step(after zoom: Double) -> Step? {
        steps.first { Self.tenths($0.zoom) > Self.tenths(zoom) } ?? steps.first
    }

    /// Whether what is framed now is a lens's own picture, uncropped.
    public func isLensFraming(_ zoom: Double) -> Bool {
        steps.contains { $0.isLens && Self.tenths($0.zoom) == Self.tenths(zoom) }
    }

    /// ".5", "1", "1.4": rounded down, so a label never claims a step that is not reached.
    public static func label(_ zoom: Double) -> String {
        let tenths = tenths(zoom)
        if tenths < 10 { return ".\(tenths)" }
        return tenths % 10 == 0 ? "\(tenths / 10)" : "\(tenths / 10).\(tenths % 10)"
    }

    private static func tenths(_ zoom: Double) -> Int {
        Int((zoom * 10 + 0.05).rounded(.down))
    }
}

/// A change of zoom Dan asks for.
public enum CameraZoomChoice: Equatable, Sendable {
    /// A tapped choice is asked for exactly: a camera that cannot frame it shares nothing rather than something else.
    case step(Double)
    /// A pinch moves within what the camera offers now. While video is held only a tap replaces the choice.
    case pinch(Double)

    /// The zoom to ask the camera for, or nil to leave the choice as it is.
    public func zoom(in range: CameraZoom, held: Bool) -> Double? {
        switch self {
        case let .step(zoom): zoom
        case let .pinch(zoom): held ? nil : range.clamped(zoom)
        }
    }
}

/// What applying a zoom reads and sets on a camera.
public protocol CameraZoomDevice: AnyObject {
    var videoZoomFactor: CGFloat { get set }
    var minAvailableVideoZoomFactor: CGFloat { get }
    var maxAvailableVideoZoomFactor: CGFloat { get }
    var displayVideoZoomFactorMultiplier: CGFloat { get }
    /// `virtualDeviceSwitchOverVideoZoomFactors` as plain numbers.
    var lensSwitchOverFactors: [Double] { get }
    func lockForConfiguration() throws
    func unlockForConfiguration()
}

public extension CameraZoomDevice {
    var zoomRange: CameraZoom {
        CameraZoom(
            minimumFactor: Double(minAvailableVideoZoomFactor),
            maximumFactor: Double(maxAvailableVideoZoomFactor),
            multiplier: Double(displayVideoZoomFactorMultiplier), switchOverFactors: lensSwitchOverFactors)
    }

    /// Frames at `zoom`, with the limits read and the factor set in one configuration. The factor the camera then
    /// holds, or nil when it cannot be configured or does not frame exactly that: no other framing passes for it.
    func applyZoom(_ zoom: Double) -> Double? {
        guard (try? lockForConfiguration()) != nil else { return nil }
        defer { unlockForConfiguration() }
        guard let factor = zoomRange.factor(for: zoom) else { return nil }
        // A factor outside the device's limits raises.
        videoZoomFactor = min(max(CGFloat(factor), minAvailableVideoZoomFactor), maxAvailableVideoZoomFactor)
        // What the camera reports is judged against what was asked, so a limit or lens that moved is not taken for it.
        let held = Double(videoZoomFactor)
        return abs(zoomRange.zoom(forFactor: held) - zoom) <= CameraZoom.tolerance ? held : nil
    }
}

/// The zoom choices of the running camera and what it frames now.
public struct CameraFraming: Equatable, Sendable {
    public let range: CameraZoom
    public let zoom: Double
    /// What was chosen, which a pinch starts from.
    public let chosen: Double
    /// The chosen zoom when this camera cannot frame it now: nothing is shared until it can again, or Dan chooses another.
    public let unavailable: Double?
    /// The chosen zoom when configuring the camera for it keeps failing: video is paused until it takes, Dan chooses
    /// again or the camera stops.
    public let stalled: Double?

    public init(range: CameraZoom, zoom: Double, requested: Double? = nil, stalled: Double? = nil) {
        self.range = range
        self.zoom = zoom
        chosen = requested ?? zoom
        unavailable = requested.flatMap { range.offers($0) ? nil : $0 }
        self.stalled = unavailable == nil ? stalled : nil
    }

    /// Nothing from the camera is shared or photographed.
    public var isPaused: Bool { unavailable != nil || stalled != nil }

    /// Whether there is a choice to show: a paused camera always names its choices, even a single one.
    public var hasZoomChoice: Bool { range.steps.count > 1 || isPaused }

    /// What the small preview's single zoom button does.
    public enum CompactTap: Equatable, Sendable {
        case select(Double), showChoices
    }

    /// It steps to the next zoom, or asks again for exactly the one the camera keeps refusing. A chosen zoom the camera
    /// cannot frame is only ever replaced by a choice Dan reads, never by this button.
    public var compactTap: CompactTap {
        if unavailable != nil { return .showChoices }
        if let stalled { return .select(stalled) }
        return range.step(after: zoom).map { .select($0.zoom) } ?? .showChoices
    }
}

/// The camera side and zoom in use. A switch takes effect only once the other camera is running, so one that fails
/// leaves both as they were.
public struct CameraSelection<Side: Equatable & Sendable>: Equatable, Sendable {
    public struct Choice: Equatable, Sendable {
        public fileprivate(set) var side: Side
        public fileprivate(set) var zoom: Double
    }

    public private(set) var running: Choice
    private var pending: Choice?

    public init(side: Side) {
        running = Choice(side: side, zoom: 1)
    }

    /// The camera being started, or the running one.
    public var target: Choice { pending ?? running }

    /// The other camera starts at 1×.
    public mutating func switching(to side: Side) {
        pending = Choice(side: side, zoom: 1)
    }

    public mutating func started() {
        running = target
        pending = nil
    }

    public mutating func failed() {
        pending = nil
    }

    public mutating func choose(zoom: Double) {
        running.zoom = zoom
    }
}

/// What Voice draws for the camera.
public enum VoiceVideoMode: Equatable, Sendable {
    case none, small, expanded, starting, refused, unavailable

    /// A camera that is on keeps its picture and Stop through a lost connection or a failed switch; only Dan's Hide
    /// puts the picture away. The other states are for a camera that is off.
    public static func showing(
        isSharing: Bool, isHidden: Bool, isExpanded: Bool, isRecovering: Bool = false, isStarting: Bool = false,
        isRefused: Bool = false, isUnavailable: Bool = false
    ) -> VoiceVideoMode {
        if isSharing { return isHidden ? .none : isExpanded ? .expanded : .small }
        if isRecovering { return .none }
        if isStarting { return .starting }
        if isRefused { return .refused }
        return isUnavailable ? .unavailable : .none
    }
}

/// One camera picture and the unbroken framing it was taken under.
public struct CameraPicture: Equatable, Sendable {
    public let jpeg: Data
    fileprivate let framing: Int
}

/// Which frames of a running camera may be sent, so nothing wider than the chosen framing leaves the phone. Frames are
/// held from the moment a zoom is asked for, the capture is interrupted or the camera changes, until that zoom has been
/// applied. Then only frames captured afterwards, while the camera still frames it, are let through. A picture kept for
/// sending later goes with any of those holds, and one already given out is no longer shared after one.
public struct CameraZoomGate: Equatable, Sendable {
    private struct Opening: Equatable, Sendable {
        let factor: Double
        let time: Int64
    }

    /// How long configuring may fail before the pause is worth telling; ordinary setup is done well within it.
    static let stallAfter: Int64 = 1_000_000_000

    /// What was chosen. What the camera reports never replaces it.
    public private(set) var requested: Double
    private var opening: Opening? {
        didSet {
            kept = nil
            framing += 1
        }
    }
    /// Counts every time the framing was opened or held, so a picture from before is told from one of now.
    private var framing = 0
    private var kept: Data?
    private var failingSince: Int64?

    public init(requested: Double = 1) {
        self.requested = requested
    }

    public var isHeld: Bool { opening == nil }

    public mutating func request(_ zoom: Double) {
        requested = zoom
        hold()
    }

    /// Something new is about to happen to the camera, so earlier refusals say nothing about it.
    public mutating func hold() {
        opening = nil
        failingSince = nil
    }

    /// The outcome of applying the request: the device factor the camera now holds, or nil when it could not be
    /// configured, and the capture clock's time then.
    public mutating func applied(factor: Double?, at time: Int64) {
        opening = factor.map { Opening(factor: $0, time: time) }
        failingSince = factor == nil ? failingSince ?? time : nil
    }

    /// The chosen zoom when the camera has refused it for long enough that the pause should be told.
    public func stalled(at time: Int64) -> Double? {
        guard let failingSince, time - failingSince >= Self.stallAfter else { return nil }
        return requested
    }

    /// Whether the camera frames what was applied.
    public func holds(factor: Double) -> Bool {
        opening.map { abs($0.factor - factor) < 0.01 } ?? false
    }

    /// Keeps the picture of an admitted frame, unless the camera moved while it was being encoded.
    public mutating func keep(_ picture: Data, factor: Double) {
        guard holds(factor: factor) else {
            opening = nil
            return
        }
        kept = picture
    }

    /// The kept picture while the camera still frames what it was taken at; nil `factor` means it is not capturing.
    /// Once dropped, only a newly kept one is given out.
    public mutating func picture(factor: Double?) -> CameraPicture? {
        guard let factor else {
            kept = nil
            return nil
        }
        guard holds(factor: factor) else {
            opening = nil
            return nil
        }
        return kept.map { CameraPicture(jpeg: $0, framing: framing) }
    }

    /// Whether `picture` still shows what is shared: the camera is capturing and nothing has held it since. A later
    /// return to the same zoom does not bring it back.
    public mutating func shares(_ picture: CameraPicture, factor: Double?) -> Bool {
        guard let factor, holds(factor: factor) else {
            opening = nil
            return false
        }
        return picture.framing == framing
    }

    /// Whether a frame captured at `time`, while the camera frames `factor`, may be sent. A camera that moved since is
    /// held until the request is applied again.
    public mutating func admits(factor: Double, at time: Int64) -> Bool {
        guard holds(factor: factor), let opening else {
            self.opening = nil
            return false
        }
        // A frame from before the zoom was applied can still be on its way, showing the earlier framing.
        return time > opening.time
    }
}

public enum CameraOpening {
    /// The first camera facing `side` that opens, in the order given. Nil when none does: another side is never asked
    /// for.
    public static func first<Side, Device, Opened>(
        on side: Side, devices: (Side) -> [Device], open: (Device) -> Opened?
    ) -> Opened? {
        for device in devices(side) {
            if let opened = open(device) { return opened }
        }
        return nil
    }
}

public enum CameraTap {
    /// Where a tap on an upright camera picture lands in the sensor's own 0...1 space, which focus and exposure use.
    /// The picture is centred in `view`, cropped to fill it or whole within it, and not mirrored. `rotation` is the
    /// clockwise turn that makes a sensor frame upright. Nil outside the picture.
    public static func sensorPoint(
        for point: CGPoint, view: CGSize, picture: CGSize, fills: Bool, rotation: Int
    ) -> CGPoint? {
        guard view.width > 0, view.height > 0, picture.width > 0, picture.height > 0 else { return nil }
        let horizontal = view.width / picture.width
        let vertical = view.height / picture.height
        let scale = fills ? max(horizontal, vertical) : min(horizontal, vertical)
        let drawn = CGSize(width: picture.width * scale, height: picture.height * scale)
        let u = (point.x - (view.width - drawn.width) / 2) / drawn.width
        let v = (point.y - (view.height - drawn.height) / 2) / drawn.height
        guard (0...1).contains(u), (0...1).contains(v) else { return nil }
        switch rotation {
        case 0: return CGPoint(x: u, y: v)
        case 90: return CGPoint(x: v, y: 1 - u)
        case 180: return CGPoint(x: 1 - u, y: 1 - v)
        case 270: return CGPoint(x: 1 - v, y: u)
        default: return nil
        }
    }
}

#if os(iOS)
extension AVCaptureDevice: CameraZoomDevice {
    public var lensSwitchOverFactors: [Double] { virtualDeviceSwitchOverVideoZoomFactors.map(\.doubleValue) }
}

/// The camera both kinds of video and Jarvis Camera use: one multi-lens device behind, so a zoom change never swaps the
/// input, and only ever the side that was asked for.
public enum CameraDevice {
    /// The cameras facing `position`, the best first. Never one facing the other way.
    public static func devices(on position: AVCaptureDevice.Position) -> [AVCaptureDevice] {
        let types: [AVCaptureDevice.DeviceType] = position == .back
            ? [.builtInTripleCamera, .builtInDualWideCamera, .builtInDualCamera, .builtInWideAngleCamera,
               .builtInUltraWideCamera, .builtInTelephotoCamera]
            : [.builtInWideAngleCamera, .builtInTrueDepthCamera, .builtInUltraWideCamera]
        return types.compactMap { AVCaptureDevice.default($0, for: .video, position: position) }
    }

    public static func on(_ position: AVCaptureDevice.Position) -> AVCaptureDevice? { devices(on: position).first }

    /// A frame time in nanoseconds.
    public static func nanoseconds(_ time: CMTime) -> Int64 {
        Int64(CMTimeGetSeconds(time) * 1_000_000_000)
    }

    /// Now, on the clock that stamps the session's frames.
    public static func now(of session: AVCaptureSession) -> Int64 {
        nanoseconds(CMClockGetTime(session.synchronizationClock ?? CMClockGetHostTimeClock()))
    }

    public static func framing(
        of device: AVCaptureDevice, requested: Double? = nil, stalled: Double? = nil
    ) -> CameraFraming {
        let range = device.zoomRange
        return CameraFraming(
            range: range, zoom: range.zoom(forFactor: device.videoZoomFactor), requested: requested, stalled: stalled)
    }

    /// Focuses and meters there and keeps adjusting, so a changed framing stays sharp. False when the camera can do
    /// neither at a point.
    @discardableResult
    public static func focus(_ device: AVCaptureDevice, at point: CGPoint) -> Bool {
        let focusModes: [AVCaptureDevice.FocusMode] = [.continuousAutoFocus, .autoFocus]
        let exposureModes: [AVCaptureDevice.ExposureMode] = [.continuousAutoExposure, .autoExpose]
        let focus = device.isFocusPointOfInterestSupported
            ? focusModes.first(where: device.isFocusModeSupported) : nil
        let exposure = device.isExposurePointOfInterestSupported
            ? exposureModes.first(where: device.isExposureModeSupported) : nil
        guard focus != nil || exposure != nil, (try? device.lockForConfiguration()) != nil else { return false }
        if let focus {
            device.focusPointOfInterest = point
            device.focusMode = focus
        }
        if let exposure {
            device.exposurePointOfInterest = point
            device.exposureMode = exposure
        }
        device.unlockForConfiguration()
        return true
    }

    /// Back to the middle of the picture, so an earlier tap does not carry into a new framing.
    public static func resetFocus(_ device: AVCaptureDevice) {
        focus(device, at: CGPoint(x: 0.5, y: 0.5))
    }
}
#endif
