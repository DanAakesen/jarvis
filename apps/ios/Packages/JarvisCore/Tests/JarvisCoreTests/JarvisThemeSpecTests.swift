import XCTest
@testable import JarvisCore

final class JarvisThemeSpecTests: XCTestCase {
    func testSharedProfileCodableRoundTripAndDecodeClamps() throws {
        let profile = JarvisThemeProfile(density: .spacious, radius: 12, motionScale: 0.5)
        let data = try JSONEncoder().encode(profile)
        XCTAssertEqual(try JSONDecoder().decode(JarvisThemeProfile.self, from: data), profile)

        let outOfRange = Data("{\"density\":\"compact\",\"radius\":90,\"motionScale\":4}".utf8)
        let decoded = try JSONDecoder().decode(JarvisThemeProfile.self, from: outOfRange)
        XCTAssertEqual(decoded.radius, 24)
        XCTAssertEqual(decoded.motionScale, 2)
    }
}
