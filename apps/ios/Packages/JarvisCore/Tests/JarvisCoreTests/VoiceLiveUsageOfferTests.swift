import XCTest
@testable import JarvisCore

final class VoiceLiveUsageOfferTests: XCTestCase {
    func testANormalHangUpOffersNothing() {
        var offer = VoiceLiveUsageOffer()
        offer.ownerEnded(returnToChat: true)
        XCTAssertFalse(offer.isOffered)

        // The host reporting a plain hang-up is not a fault either.
        offer.callEnded(isFault: false)
        XCTAssertFalse(offer.isOffered)
    }

    func testAFaultStaysOfferedWhenDanClosesTheFailedScreen() {
        var offer = VoiceLiveUsageOffer()
        offer.callEnded(isFault: true)
        offer.ownerEnded(returnToChat: true)
        XCTAssertTrue(offer.isOffered)

        offer.ownerEnded(returnToChat: false)
        XCTAssertFalse(offer.isOffered)
    }

    /// Closing the stopped-call notice closes that call's usage check too, even if the call reports its end again.
    func testAClosedOfferStaysClosedForItsCallButNotTheNext() {
        var offer = VoiceLiveUsageOffer()
        offer.callEnded(isFault: true)
        offer.dismiss()
        offer.callEnded(isFault: true)
        XCTAssertFalse(offer.isOffered)

        offer.withdraw()
        offer.callEnded(isFault: true)
        XCTAssertTrue(offer.isOffered)
    }
}
