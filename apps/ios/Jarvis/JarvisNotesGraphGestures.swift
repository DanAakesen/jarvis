import SwiftUI
import UIKit

/// The Graph's touch layer (`motion.md`, "The Graph"): one finger turns the sphere, a pinch zooms, a tap picks a
/// point. While two fingers pinch, the turn waits, as in `graph2.js`. The strip at the leading edge is left to the
/// system back swipe.
/// API: UIPanGestureRecognizer, UIPinchGestureRecognizer, UITapGestureRecognizer, UIGestureRecognizerDelegate.
struct JarvisGraphGestureLayer: UIViewRepresentable {
    /// A finger lands: the turn holds still under it.
    var onTouchDown: () -> Void
    /// One-finger drag since the last call, in points.
    var onDrag: (CGSize) -> Void
    /// Pinch scale since the last call.
    var onPinch: (CGFloat) -> Void
    /// Every finger is up; the last horizontal drag velocity in points per second.
    var onEnded: (CGFloat) -> Void
    var onTap: (CGPoint) -> Void
    /// A sheet or another presented screen now lies over the Graph (true), or has gone (false).
    var onCovered: (Bool) -> Void

    static let leadingEdgeInset: CGFloat = 24

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIView {
        let view = JarvisGraphTouchView()
        view.onCovered = { [weak coordinator = context.coordinator] covered in coordinator?.parent.onCovered(covered) }
        view.backgroundColor = .clear
        view.isMultipleTouchEnabled = true
        let coordinator = context.coordinator
        coordinator.pan.addTarget(coordinator, action: #selector(Coordinator.handlePan(_:)))
        coordinator.pan.maximumNumberOfTouches = 1
        coordinator.pinch.addTarget(coordinator, action: #selector(Coordinator.handlePinch(_:)))
        coordinator.tap.addTarget(coordinator, action: #selector(Coordinator.handleTap(_:)))
        coordinator.touchDown.addTarget(coordinator, action: #selector(Coordinator.handleTouchDown(_:)))
        coordinator.touchDown.minimumPressDuration = 0
        coordinator.touchDown.allowableMovement = .greatestFiniteMagnitude
        coordinator.touchDown.cancelsTouchesInView = false
        for recogniser in coordinator.recognisers {
            recogniser.delegate = coordinator
            view.addGestureRecognizer(recogniser)
        }
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        context.coordinator.parent = self
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var parent: JarvisGraphGestureLayer
        let pan = UIPanGestureRecognizer()
        let pinch = UIPinchGestureRecognizer()
        let tap = UITapGestureRecognizer()
        let touchDown = UILongPressGestureRecognizer()
        private var active = 0
        private var velocity: CGFloat = 0

        var recognisers: [UIGestureRecognizer] { [pan, pinch, tap, touchDown] }

        init(_ parent: JarvisGraphGestureLayer) {
            self.parent = parent
        }

        private var isPinching: Bool { pinch.state == .began || pinch.state == .changed }

        private func began() { active += 1 }

        private func ended() {
            active = max(0, active - 1)
            guard active == 0 else { return }
            let last = velocity
            velocity = 0
            parent.onEnded(last)
        }

        @objc func handleTouchDown(_ recogniser: UILongPressGestureRecognizer) {
            switch recogniser.state {
            case .began: parent.onTouchDown()
            case .ended, .cancelled, .failed: if active == 0 { parent.onEnded(0) }
            default: break
            }
        }

        @objc func handlePan(_ recogniser: UIPanGestureRecognizer) {
            switch recogniser.state {
            case .began:
                began()
            case .changed:
                let translation = recogniser.translation(in: recogniser.view)
                recogniser.setTranslation(.zero, in: recogniser.view)
                guard !isPinching else { return }
                parent.onDrag(CGSize(width: translation.x, height: translation.y))
            case .ended, .cancelled:
                velocity = recogniser.state == .ended && !isPinching ? recogniser.velocity(in: recogniser.view).x : 0
                ended()
            default:
                break
            }
        }

        @objc func handlePinch(_ recogniser: UIPinchGestureRecognizer) {
            switch recogniser.state {
            case .began:
                began()
            case .changed:
                parent.onPinch(recogniser.scale)
                recogniser.scale = 1
            case .ended, .cancelled:
                velocity = 0
                ended()
            default:
                break
            }
        }

        @objc func handleTap(_ recogniser: UITapGestureRecognizer) {
            guard recogniser.state == .ended else { return }
            parent.onTap(recogniser.location(in: recogniser.view))
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
        ) -> Bool {
            if gestureRecognizer === touchDown || other === touchDown { return true }
            let together: [UIGestureRecognizer] = [pan, pinch]
            return together.contains { $0 === gestureRecognizer } && together.contains { $0 === other }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard gestureRecognizer === pan, let view = gestureRecognizer.view else { return true }
            return touch.location(in: view).x > JarvisGraphGestureLayer.leadingEdgeInset
        }
    }
}

/// The touch layer's view. SwiftUI sends no `onDisappear` when a sheet slides over a page, so the view looks twice a
/// second, while it is in a window, whether a presented screen that does not contain it lies on top.
/// API: UIViewController.presentedViewController, Timer.
final class JarvisGraphTouchView: UIView {
    var onCovered: ((Bool) -> Void)?
    private var timer: Timer?
    private var isCovered = false

    override func didMoveToWindow() {
        super.didMoveToWindow()
        timer?.invalidate()
        timer = nil
        guard window != nil else { return }
        let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.check() }
        }
        timer.tolerance = 0.2
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        check()
    }

    private func check() {
        var top = window?.rootViewController
        while let next = top?.presentedViewController, !next.isBeingDismissed { top = next }
        let covered = top.map { $0 !== window?.rootViewController && !isDescendant(of: $0.view) } ?? false
        guard covered != isCovered else { return }
        isCovered = covered
        onCovered?(covered)
    }
}
