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
}
