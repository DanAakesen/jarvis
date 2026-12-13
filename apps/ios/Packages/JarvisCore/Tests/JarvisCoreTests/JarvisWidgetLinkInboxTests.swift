import Foundation
import XCTest
@testable import JarvisCore

// The main actor sits on the method, not the class: Linux test discovery cannot list a main-actor test class.
final class JarvisWidgetLinkInboxTests: XCTestCase {
    @MainActor
    func testAControlLinkBeforeTheGateListensIsKeptOnceAndLaterLinksPassStraightOn() async throws {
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

    func testTheVoiceAndDictateLaunchersSayAndShowWhatTheyStart() {
        // Build 189: the control that starts Voice drew the microphone. Voice draws the composer's waveform.
        XCTAssertEqual(JarvisWidgetKind.lockTalk.topic, .voice)
        XCTAssertEqual(JarvisWidgetTopic.voice.launcherTitle?.text(language: .default), "Voice")
        XCTAssertEqual(JarvisWidgetTopic.voice.launcherSymbol, "waveform")
        XCTAssertEqual(JarvisWidgetTopic.dictate.launcherTitle?.text(language: .default), "Dictate")
        XCTAssertNotEqual(JarvisWidgetTopic.dictate.launcherSymbol, JarvisWidgetTopic.voice.launcherSymbol)
        XCTAssertFalse(JarvisWidgetTopic.voice.launcherSymbol?.hasPrefix("mic") ?? true)
    }
}
