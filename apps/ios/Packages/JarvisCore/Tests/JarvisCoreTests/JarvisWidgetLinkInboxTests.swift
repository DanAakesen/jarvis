import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class JarvisWidgetLinkInboxTests: XCTestCase {
    func testAControlLinkBeforeTheGateListensIsKeptOnceAndLaterLinksPassStraightOn() throws {
        let inbox = JarvisWidgetLinkInbox()
        var received: [URL] = []

        // A cold start: two taps before the gate listens keep only the last one; a foreign link is ignored.
        inbox.deliver(JarvisWidgetLink.url(for: .voice))
        inbox.deliver(JarvisWidgetLink.url(for: .dictate))
        inbox.deliver(try XCTUnwrap(URL(string: "https://example.invalid/voice")))
        inbox.handler = { received.append($0) }
        XCTAssertEqual(received, [JarvisWidgetLink.url(for: .dictate)])

        inbox.deliver(JarvisWidgetLink.url(for: .voice))
        XCTAssertEqual(received.count, 2)
        XCTAssertEqual(JarvisWidgetLink.destination(for: received[1]), .voice)
        XCTAssertTrue(JarvisWidgetLink.startsDictate(received[0]))

        // Setting the handler again does not replay a link already handed over.
        inbox.handler = { received.append($0) }
        XCTAssertEqual(received.count, 2)
    }
}
