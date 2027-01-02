import AVFoundation
import SwiftUI
import UIKit

/// The live camera picture. With `onFocus` a tap reports the point to focus on (in the camera's own space) and where
/// it was tapped; with `onZoom` a pinch reports its scale, and `true` when a new pinch starts.
struct VoiceCameraPreview: UIViewRepresentable {
    let session: AVCaptureSession
    var onFocus: ((_ devicePoint: CGPoint, _ viewPoint: CGPoint) -> Void)?
    var onZoom: ((_ scale: CGFloat, _ began: Bool) -> Void)?
    var onSwipeDown: (() -> Void)?
    /// The view that draws the picture, for a tap that arrives on a layer above it.
    var onView: ((PreviewView) -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.previewLayer.session = session
        view.previewLayer.videoGravity = .resizeAspectFill
        let coordinator = context.coordinator
        coordinator.view = view
        coordinator.onFocus = onFocus
        coordinator.onZoom = onZoom
        coordinator.onSwipeDown = onSwipeDown
        if onFocus != nil {
            view.addGestureRecognizer(UITapGestureRecognizer(target: coordinator, action: #selector(Coordinator.tap(_:))))
        }
        if onZoom != nil {
            view.addGestureRecognizer(UIPinchGestureRecognizer(target: coordinator, action: #selector(Coordinator.pinch(_:))))
        }
        if onSwipeDown != nil {
            let swipe = UISwipeGestureRecognizer(target: coordinator, action: #selector(Coordinator.swipe(_:)))
            swipe.direction = .down
            view.addGestureRecognizer(swipe)
        }
        onView?(view)
        return view
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {
        if uiView.previewLayer.session !== session {
            uiView.previewLayer.session = session
        }
        context.coordinator.onFocus = onFocus
        context.coordinator.onZoom = onZoom
        context.coordinator.onSwipeDown = onSwipeDown
        onView?(uiView)
    }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }

        var previewLayer: AVCaptureVideoPreviewLayer {
            layer as! AVCaptureVideoPreviewLayer
        }
    }

    @MainActor
    final class Coordinator: NSObject {
        weak var view: PreviewView?
        var onFocus: ((CGPoint, CGPoint) -> Void)?
        var onZoom: ((CGFloat, Bool) -> Void)?
        var onSwipeDown: (() -> Void)?

        @objc func swipe(_ recognizer: UISwipeGestureRecognizer) {
            onSwipeDown?()
        }

        @objc func tap(_ recognizer: UITapGestureRecognizer) {
            guard let onFocus, let view else { return }
            let point = recognizer.location(in: view)
            onFocus(view.previewLayer.captureDevicePointConverted(fromLayerPoint: point), point)
        }

        @objc func pinch(_ recognizer: UIPinchGestureRecognizer) {
            guard let onZoom else { return }
            switch recognizer.state {
            case .began: onZoom(recognizer.scale, true)
            case .changed: onZoom(recognizer.scale, false)
            default: break
            }
        }
    }
}
