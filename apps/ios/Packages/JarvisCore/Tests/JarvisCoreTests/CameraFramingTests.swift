import Foundation
import XCTest
@testable import JarvisCore

final class CameraFramingTests: XCTestCase {
    private func zooms(_ camera: CameraZoom) -> [Double] { camera.steps.map(\.zoom) }

    /// A three-lens Pro Max: ultra-wide, wide at factor 2 and a 5× telephoto at factor 10.
    private let pro = CameraZoom(minimumFactor: 1, maximumFactor: 123, multiplier: 0.5, switchOverFactors: [2, 10])

    func testAProMaxOffersItsLensesAndTheTwoTimesCrop() {
        XCTAssertEqual(zooms(pro), [0.5, 1, 2, 5])
        XCTAssertEqual(pro.steps.map(\.isLens), [true, true, false, true])
        XCTAssertEqual(pro.maximum, 10)
        // 1× on the screen is the wide lens, factor 2 on the device.
        XCTAssertEqual(pro.factor(for: 1), 2)
        XCTAssertEqual(pro.factor(for: pro.clamped(0.1)), 1)
        XCTAssertEqual(pro.factor(for: pro.clamped(40)), 20)
        XCTAssertEqual(pro.zoom(forFactor: 10), 5)
    }

    func testOtherPhonesOfferOnlyWhatTheirLensesCanCarry() {
        // Three times telephoto: it is a choice of its own, and 5× is a modest crop of it.
        let fifteenPro = CameraZoom(minimumFactor: 1, maximumFactor: 100, multiplier: 0.5, switchOverFactors: [2, 6])
        XCTAssertEqual(zooms(fifteenPro), [0.5, 1, 2, 3, 5])
        // Ultra-wide and wide only: 5× would be five times a crop, so it is not offered.
        let dualWide = CameraZoom(minimumFactor: 1, maximumFactor: 100, multiplier: 0.5, switchOverFactors: [2])
        XCTAssertEqual(zooms(dualWide), [0.5, 1, 2])
        XCTAssertEqual(dualWide.maximum, 6)
        // One lens, as the front camera has: no .5, and 2× is a crop.
        let front = CameraZoom(minimumFactor: 1, maximumFactor: 16, multiplier: 1, switchOverFactors: [])
        XCTAssertEqual(zooms(front), [1, 2])
        XCTAssertEqual(front.steps.map(\.isLens), [true, false])
        // A format that cannot zoom offers one framing, so no selector.
        let fixed = CameraZoom(minimumFactor: 1, maximumFactor: 1, multiplier: 1, switchOverFactors: [])
        XCTAssertEqual(zooms(fixed), [1])
    }

    func testTheLabelAndSelectionFollowWhatIsFramed() {
        XCTAssertEqual(CameraZoom.label(0.5), ".5")
        XCTAssertEqual(CameraZoom.label(1), "1")
        XCTAssertEqual(CameraZoom.label(1.96), "1.9")
        XCTAssertEqual(CameraZoom.label(4.999999), "5")
        // Between steps the reached one stays chosen and reads the current zoom, never the next step early.
        XCTAssertEqual(pro.selectedStep(at: 1.96)?.zoom, 1)
        XCTAssertEqual(pro.selectedStep(at: 1.999999)?.zoom, 2)
        XCTAssertEqual(pro.selectedStep(at: 0.7)?.zoom, 0.5)
        XCTAssertEqual(pro.selectedStep(at: 8)?.zoom, 5)
        XCTAssertTrue(pro.isLensFraming(5))
        XCTAssertFalse(pro.isLensFraming(2))
        XCTAssertFalse(pro.isLensFraming(1.4))
        XCTAssertEqual(pro.step(after: 1)?.zoom, 2)
        XCTAssertEqual(pro.step(after: 1.4)?.zoom, 2)
        XCTAssertEqual(pro.step(after: 5)?.zoom, 0.5)
    }

    func testFramesAreHeldUntilTheChosenZoomIsReallyApplied() {
        var gate = CameraZoomGate()
        gate.request(5)
        XCTAssertFalse(gate.admits(factor: 2, at: 10))
        // The camera could not be configured: it still frames wider, so nothing goes and the choice stays.
        gate.applied(factor: nil, at: 20)
        XCTAssertTrue(gate.isHeld)
        XCTAssertFalse(gate.admits(factor: 2, at: 30))
        XCTAssertEqual(gate.requested, 5)
        gate.applied(factor: 10, at: 40)
        // A frame captured before the zoom took is still on its way.
        XCTAssertFalse(gate.admits(factor: 10, at: 40))
        XCTAssertTrue(gate.admits(factor: 10, at: 41))
        // A new choice holds again until it too is applied.
        gate.request(2)
        XCTAssertFalse(gate.admits(factor: 10, at: 50))
        gate.applied(factor: 4, at: 60)
        XCTAssertTrue(gate.admits(factor: 4, at: 61))
    }

    func testAChosenZoomTheCameraCannotFrameIsNeverSwappedForAWiderOne() {
        // 5× was chosen; reopened, or on another format, the camera reaches 2×.
        let limited = CameraZoom(minimumFactor: 1, maximumFactor: 4, multiplier: 0.5, switchOverFactors: [2])
        XCTAssertNil(limited.factor(for: 5))
        let held = CameraFraming(range: limited, zoom: 1, requested: 5)
        XCTAssertEqual(held.unavailable, 5)
        // Choosing one it offers, or the 5× coming back, ends it.
        XCTAssertNil(CameraFraming(range: limited, zoom: 2, requested: 2).unavailable)
        XCTAssertNil(CameraFraming(range: pro, zoom: 5, requested: 5).unavailable)
        XCTAssertEqual(pro.factor(for: 5), 10)
    }

    func testAFailedSwitchKeepsBothTheSideAndTheZoom() {
        var camera = CameraSelection(side: "rear")
        camera.choose(zoom: 5)
        camera.switching(to: "front")
        XCTAssertEqual(camera.target.side, "front")
        XCTAssertEqual(camera.target.zoom, 1)
        camera.failed()
        // A restart opens what was running, not the other side and not a wider rear view.
        XCTAssertEqual(camera.target.side, "rear")
        XCTAssertEqual(camera.target.zoom, 5)

        camera.switching(to: "front")
        camera.started()
        XCTAssertEqual(camera.running.side, "front")
        XCTAssertEqual(camera.running.zoom, 1)
    }

    func testACameraThatIsOnKeepsItsPictureAndStop() {
        // A switch that failed with the old camera still sending, and a lost connection.
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: true, isHidden: false, isExpanded: false, isUnavailable: true), .small)
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: true, isHidden: false, isExpanded: true, isRecovering: true), .expanded)
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: true, isHidden: false, isExpanded: false, isStarting: true), .small)
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: true, isHidden: true, isExpanded: true), VoiceVideoMode.none)
        // Only a camera that is off says it is unavailable.
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: false, isHidden: false, isExpanded: false, isUnavailable: true),
            .unavailable)
    }

    func testAnInterruptionOrACameraThatMovedHoldsFramesUntilApplyingAgain() {
        var gate = CameraZoomGate(requested: 5)
        gate.applied(factor: 10, at: 0)
        gate.hold()
        // Resumed: the factor alone proves nothing until the request has been applied again.
        XCTAssertFalse(gate.admits(factor: 10, at: 100))
        gate.applied(factor: 10, at: 110)
        XCTAssertTrue(gate.admits(factor: 10, at: 120))
        // Restarted or reframed behind the gate's back: widest lens first.
        XCTAssertFalse(gate.admits(factor: 1, at: 130))
        XCTAssertFalse(gate.admits(factor: 10, at: 140))
        XCTAssertTrue(gate.isHeld)
        XCTAssertEqual(gate.requested, 5)
    }

    func testACameraOnlyOpensOnTheChosenSide() {
        var asked: [String] = []
        func open(_ side: String, accepting accepted: Set<String>) -> String? {
            CameraOpening.first(
                on: side,
                devices: { side in
                    asked.append(side)
                    return side == "front" ? ["front wide", "front depth"] : ["back triple"]
                },
                open: { accepted.contains($0) ? $0 : nil })
        }
        // The next camera on the same side is tried.
        XCTAssertEqual(open("front", accepting: ["front depth", "back triple"]), "front depth")
        // With none on that side, the other side is not opened in its place.
        XCTAssertNil(open("front", accepting: ["back triple"]))
        XCTAssertEqual(asked, ["front", "front"])
    }

    private func sensor(
        _ x: Double, _ y: Double, view: CGSize, fills: Bool, rotation: Int
    ) -> CGPoint? {
        CameraTap.sensorPoint(
            for: CGPoint(x: x, y: y), view: view, picture: CGSize(width: 720, height: 1280), fills: fills,
            rotation: rotation)
    }

    private func assert(_ point: CGPoint?, _ x: Double, _ y: Double, line: UInt = #line) {
        guard let point else { return XCTFail("No point", line: line) }
        XCTAssertEqual(point.x, x, accuracy: 0.001, line: line)
        XCTAssertEqual(point.y, y, accuracy: 0.001, line: line)
    }

    func testATapOnTheUprightPictureLandsOnTheSensorInEveryHolding() {
        let view = CGSize(width: 360, height: 640)
        // A quarter across and down: held upright the sensor lies on its side.
        assert(sensor(90, 160, view: view, fills: true, rotation: 90), 0.25, 0.75)
        assert(sensor(90, 160, view: view, fills: true, rotation: 0), 0.25, 0.25)
        assert(sensor(90, 160, view: view, fills: true, rotation: 180), 0.75, 0.75)
        assert(sensor(90, 160, view: view, fills: true, rotation: 270), 0.75, 0.25)
        XCTAssertNil(sensor(90, 160, view: view, fills: true, rotation: 45))
    }

    func testACroppedPictureAndALetterboxedPictureAreTakenIntoAccount() {
        // A square view that fills: the tall picture is cut at the top and bottom.
        let square = CGSize(width: 360, height: 360)
        assert(sensor(180, 0, view: square, fills: true, rotation: 0), 0.5, 0.21875)
        // The same view showing the whole picture has bars at the sides, where there is nothing to focus on.
        XCTAssertNil(sensor(10, 180, view: square, fills: false, rotation: 0))
        assert(sensor(180, 180, view: square, fills: false, rotation: 0), 0.5, 0.5)
        XCTAssertNil(sensor(0, 0, view: .zero, fills: true, rotation: 0))
    }
}
