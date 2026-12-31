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
    private static let tolerance = 0.01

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

    public func factor(for zoom: Double) -> Double { clamped(zoom) / multiplier }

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

/// The zoom choices of the running camera and what it frames now.
public struct CameraFraming: Equatable, Sendable {
    public let range: CameraZoom
    public let zoom: Double

    public init(range: CameraZoom, zoom: Double) {
        self.range = range
        self.zoom = zoom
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
/// The camera both kinds of video and Jarvis Camera use: one multi-lens device behind, so a zoom change never swaps the
/// input, and only ever the side that was asked for.
public enum CameraDevice {
    public static func on(_ position: AVCaptureDevice.Position) -> AVCaptureDevice? {
        let types: [AVCaptureDevice.DeviceType] = position == .back
            ? [.builtInTripleCamera, .builtInDualWideCamera, .builtInDualCamera, .builtInWideAngleCamera]
            : [.builtInWideAngleCamera]
        return types.lazy.compactMap { AVCaptureDevice.default($0, for: .video, position: position) }.first
    }

    public static func range(of device: AVCaptureDevice) -> CameraZoom {
        CameraZoom(
            minimumFactor: device.minAvailableVideoZoomFactor,
            maximumFactor: device.maxAvailableVideoZoomFactor,
            multiplier: device.displayVideoZoomFactorMultiplier,
            switchOverFactors: device.virtualDeviceSwitchOverVideoZoomFactors.map(\.doubleValue))
    }

    public static func framing(of device: AVCaptureDevice) -> CameraFraming {
        let range = range(of: device)
        return CameraFraming(range: range, zoom: range.zoom(forFactor: device.videoZoomFactor))
    }

    /// Frames at `zoom`, clamped to what the active format allows. Returns what the camera frames afterwards.
    @discardableResult
    public static func setZoom(_ zoom: Double, on device: AVCaptureDevice) -> Double {
        let range = range(of: device)
        if (try? device.lockForConfiguration()) != nil {
            device.videoZoomFactor = min(
                max(CGFloat(range.factor(for: zoom)), device.minAvailableVideoZoomFactor),
                device.maxAvailableVideoZoomFactor)
            device.unlockForConfiguration()
        }
        return range.zoom(forFactor: device.videoZoomFactor)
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
