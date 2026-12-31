import Foundation
import XCTest
@testable import JarvisCore

final class JarvisBackdropTests: XCTestCase {
    private let revision = String(repeating: "9e", count: 16)

    func testChoiceNeedsWhatItDrawsElseItIsTheDottedPage() {
        XCTAssertEqual(JarvisBackdropChoice(values: [:]), .dots)
        XCTAssertEqual(JarvisBackdropChoice(values: ["backdrop": .string("dots"), "backdrop-color": .string("#FFD400")]), .dots)
        XCTAssertEqual(JarvisBackdropChoice(values: ["backdrop": .string("color"), "backdrop-color": .string("#ffd400")]), .color("#FFD400"))
        XCTAssertEqual(JarvisBackdropChoice(values: ["backdrop": .string("image"), "backdrop-image": .string(revision)]), .image(revision))
        // A choice without its colour or picture, or with a malformed one, is dots, never a blank page.
        for values: [String: JarvisSettingsValue] in [
            ["backdrop": .string("color")], ["backdrop": .string("color"), "backdrop-color": .null],
            ["backdrop": .string("color"), "backdrop-color": .string("#FFD40080")],
            ["backdrop": .string("image")], ["backdrop": .string("image"), "backdrop-image": .string("../etc")],
            ["backdrop": .string("image"), "backdrop-image": .string(revision.uppercased())],
            ["backdrop": .string("video"), "backdrop-image": .string(revision)],
        ] {
            XCTAssertEqual(JarvisBackdropChoice(values: values), .dots)
        }
    }

    func testReturningToDotsKeepsTheStoredColourAndPictureForNextTime() {
        let stored: [String: JarvisSettingsValue] = [
            "backdrop": .string("dots"), "backdrop-color": .string("#5A3E2B"), "backdrop-image": .string(revision),
        ]
        XCTAssertEqual(JarvisBackdropChoice(values: stored), .dots)
        var again = stored
        again["backdrop"] = .string("image")
        XCTAssertEqual(JarvisBackdropChoice(values: again), .image(revision))
    }

    func testOpeningDrawsHomesBackdropButThePictureOnlyForTheUnlockedOwnerInView() {
        let states = [false, true]
        for isUnlocked in states {
            for isCovered in states {
                for hasPicture in states {
                    let shown = { (choice: JarvisBackdropChoice) in
                        choice.underOpening(isUnlocked: isUnlocked, isCovered: isCovered, hasPicture: hasPicture)
                    }
                    XCTAssertEqual(shown(.dots), .dots)
                    XCTAssertEqual(shown(.color("#000000")), .color("#000000"))
                    // Locked, signed out, in the app switcher or not on this phone yet: the plain page, neither the
                    // picture nor the dots.
                    XCTAssertEqual(shown(.image(revision)),
                                   isUnlocked && !isCovered && hasPicture ? .image(revision) : nil)
                }
            }
        }
        XCTAssertEqual(JarvisBackdropChoice.color("#000000").look(mode: .dark), .color("#000000"), "black stays black")
    }

    func testSignOutKeepsTheColourOrDotsAndNothingOfAPicture() {
        for choice in [JarvisBackdropChoice.dots, .color("#000000")] {
            XCTAssertEqual(JarvisBackdropChoice.signedOut(kept: choice.keptForGate), choice)
        }
        let kept = JarvisBackdropChoice.image(revision).keptForGate
        XCTAssertFalse(kept.contains(revision), "no picture reference stays behind")
        XCTAssertNil(JarvisBackdropChoice.signedOut(kept: kept), "the plain page, not the default dots")
        XCTAssertEqual(JarvisBackdropChoice.signedOut(kept: nil), .dots)
        XCTAssertEqual(JarvisBackdropChoice.signedOut(kept: "../etc"), .dots)
    }

    func testReadableColourMatchesTheSharedContract() {
        // Vectors from packages/contracts/src/backdrop.js, so every device shows the same shade.
        XCTAssertEqual(JarvisBackdropRules.readableColor("#FFD400", mode: .dark), "#473C0D")
        XCTAssertEqual(JarvisBackdropRules.readableColor("#5A3E2B", mode: .dark), "#553B29")
        XCTAssertEqual(JarvisBackdropRules.readableColor("#000000", mode: .light), "#CCCAC9")
        XCTAssertEqual(JarvisBackdropRules.readableColor("#E8DCCB", mode: .light), "#E8DCCB")
        XCTAssertEqual(JarvisBackdropRules.readableColor("#FFFFFF", mode: .dark), "#3E3C3B")
        XCTAssertEqual(JarvisBackdropRules.readableColor("#2a1f14", mode: .dark), "#2A1F14")
        XCTAssertNil(JarvisBackdropRules.readableColor("yellow", mode: .dark))
        XCTAssertEqual(try XCTUnwrap(JarvisBackdropRules.pageAmount(of: "#FFD400", mode: .dark)), 0.781, accuracy: 0.0005)
        XCTAssertEqual(try XCTUnwrap(JarvisBackdropRules.pageAmount(of: "#FFFFFF", mode: .dark)), 0.823, accuracy: 0.0005)
        XCTAssertEqual(JarvisBackdropRules.pageAmount(of: "#141211", mode: .dark), 0)
        XCTAssertEqual(JarvisBackdropRules.scrimOpacity(mode: .dark), 0.823, accuracy: 0.0005)
        XCTAssertEqual(JarvisBackdropRules.scrimOpacity(mode: .light), 0.824, accuracy: 0.0005)
        XCTAssertEqual(try XCTUnwrap(JarvisBackdropRules.contrastRatio("#FFFFFF", "#000000")), 21, accuracy: 0.0001)
    }

    func testEveryShownColourKeepsMutedAndFaintTextReadable() throws {
        let muted: [JarvisThemeMode: (ink: String, faint: String)] = [
            .dark: ("#b6afae", "#918a89"), .light: ("#56524d", "#666e6b"),
        ]
        for mode in [JarvisThemeMode.dark, .light] {
            let inks = try XCTUnwrap(muted[mode])
            for hex in ["#FFFFFF", "#000000", "#FFD400", "#00FFFF", "#FF00AA", "#808080", "#5A3E2B", "#E8DCCB", "#123456"] {
                let shown = try XCTUnwrap(JarvisBackdropRules.readableColor(hex, mode: mode))
                XCTAssertGreaterThanOrEqual(try XCTUnwrap(JarvisBackdropRules.contrastRatio(shown, inks.ink)), 4.5, "\(hex) \(mode)")
                XCTAssertGreaterThanOrEqual(try XCTUnwrap(JarvisBackdropRules.contrastRatio(shown, inks.faint)), 3, "\(hex) \(mode)")
            }
        }
    }

    func testSurfacesOverAChosenColourKeepMutedAndFaintTextReadableAtEveryGlass() throws {
        XCTAssertEqual(JarvisBackdropRules.surfaceOpacity(glass: JarvisDesignTokens.AppearanceDefault.glass),
                       JarvisBackdropRules.surfaceOpacity, accuracy: 0.0001)
        XCTAssertEqual(JarvisBackdropRules.surfaceOpacity(glass: 1), JarvisBackdropRules.surfaceOpacityFloor, accuracy: 0.0001)
        XCTAssertLessThanOrEqual(JarvisBackdropRules.surfaceOpacity(glass: 0), 1)

        func hex(_ colour: JarvisRGBA) -> String {
            String(format: "#%02X%02X%02X", Int((colour.red * 255).rounded()), Int((colour.green * 255).rounded()),
                   Int((colour.blue * 255).rounded()))
        }
        let chosen = ["#FFFFFF", "#000000", "#FF0000", "#00FF00", "#0000FF", "#FFD400", "#00FFFF", "#FF00FF", "#808080"]
        for theme in JarvisThemeID.allCases {
            for mode in [JarvisThemeMode.dark, .light] {
                let tokens = JarvisDesignTokens.colors(theme: theme, mode: mode)
                for hexColour in chosen {
                    let backdrop = try XCTUnwrap(JarvisRGBA(hex: try XCTUnwrap(JarvisBackdropRules.readableColor(hexColour, mode: mode))))
                    for surface in [tokens.surface, tokens.surfaceRaised, tokens.surfaceSunken] {
                        // The worst case is the most transparent surface; SwiftUI blends in sRGB.
                        let amount = JarvisBackdropRules.surfaceOpacityFloor
                        let shown = JarvisRGBA(red: surface.red * amount + backdrop.red * (1 - amount),
                                               green: surface.green * amount + backdrop.green * (1 - amount),
                                               blue: surface.blue * amount + backdrop.blue * (1 - amount))
                        for (ink, target) in [(tokens.inkMuted, 4.5), (tokens.inkFaint, 3.0)] {
                            let solid = try XCTUnwrap(JarvisBackdropRules.contrastRatio(hex(surface), hex(ink)))
                            let mixed = try XCTUnwrap(JarvisBackdropRules.contrastRatio(hex(shown), hex(ink)))
                            XCTAssertGreaterThanOrEqual(mixed, min(target, solid) - 0.05, "\(theme) \(mode) \(hexColour)")
                        }
                    }
                }
            }
        }
    }

    func testLookIsTheDottedPageUntilTheChoiceCanBeDrawn() {
        XCTAssertEqual(JarvisBackdropChoice.dots.look(mode: .dark), .dots)
        XCTAssertEqual(JarvisBackdropChoice.color("#FFD400").look(mode: .dark), .color("#473C0D"))
        XCTAssertEqual(JarvisBackdropChoice.image(revision).look(mode: .light), .image(revision: revision, scrim: JarvisBackdropRules.scrimOpacity(mode: .light)))
        XCTAssertEqual(JarvisBackdropChoice.image(revision).revision, revision)
        XCTAssertNil(JarvisBackdropChoice.color("#FFD400").revision)
    }

    // MARK: Measured pictures

    /// 32 x 16: white on the left half, the dark page on the right, one yellow pixel in the upper right half.
    private func contrastPicture() -> (rgba: [UInt8], width: Int, height: Int) {
        let width = 32, height = 16
        var rgba = [UInt8](repeating: 255, count: width * height * 4)
        for y in 0..<height {
            for x in 0..<width {
                var colour: [UInt8] = x < 16 ? [255, 255, 255] : [20, 18, 17]
                if x == 20, y == 3 { colour = [255, 212, 0] }
                let at = (y * width + x) * 4
                rgba[at] = colour[0]; rgba[at + 1] = colour[1]; rgba[at + 2] = colour[2]
            }
        }
        return (rgba, width, height)
    }

    /// 20 x 10, so the grid cells are not a whole number of pixels wide.
    private func gradientPicture() -> (rgba: [UInt8], width: Int, height: Int) {
        let width = 20, height = 10
        var rgba = [UInt8](repeating: 255, count: width * height * 4)
        for y in 0..<height {
            for x in 0..<width {
                let value = (x * 13 + y * 29) % 256
                let at = (y * width + x) * 4
                rgba[at] = UInt8(value); rgba[at + 1] = UInt8((value * 3) % 256); rgba[at + 2] = UInt8(255 - value)
            }
        }
        return (rgba, width, height)
    }

    func testToneGridKeepsTheLightestAndDarkestColourOfEveryCell() throws {
        // Vectors from backdropToneGrid in packages/contracts/src/backdrop.js, so every device measures a picture alike.
        let picture = contrastPicture()
        let grid = try XCTUnwrap(JarvisBackdropRules.toneGrid(rgba: picture.rgba, width: picture.width, height: picture.height))
        XCTAssertEqual(grid.columns, 4)
        XCTAssertEqual(grid.rows, 2)
        XCTAssertEqual(grid.lightest, [255, 255, 255, 255, 255, 255, 255, 212, 0, 20, 18, 17,
                                       255, 255, 255, 255, 255, 255, 20, 18, 17, 20, 18, 17])
        XCTAssertEqual(grid.darkest, [255, 255, 255, 255, 255, 255, 20, 18, 17, 20, 18, 17,
                                      255, 255, 255, 255, 255, 255, 20, 18, 17, 20, 18, 17])

        let gradient = gradientPicture()
        let odd = try XCTUnwrap(JarvisBackdropRules.toneGrid(rgba: gradient.rgba, width: gradient.width, height: gradient.height))
        XCTAssertEqual(odd.columns, 3)
        XCTAssertEqual(odd.rows, 2)
        XCTAssertEqual(odd.lightest, [168, 248, 87, 169, 251, 86, 253, 247, 2, 255, 253, 0, 249, 235, 6, 252, 244, 3])
        XCTAssertEqual(odd.darkest, [87, 5, 168, 91, 17, 164, 94, 26, 161, 2, 6, 253, 87, 5, 168, 97, 35, 158])
    }

    func testToneGridNeedsAllItsPixels() {
        XCTAssertNil(JarvisBackdropRules.toneGrid(rgba: [UInt8](repeating: 0, count: 4 * 4 * 4 - 1), width: 4, height: 4))
        XCTAssertNil(JarvisBackdropRules.toneGrid(rgba: [], width: 0, height: 4))
        XCTAssertEqual(JarvisBackdropRules.toneGrid(rgba: [10, 20, 30, 255], width: 1, height: 1)?.lightest, [10, 20, 30])
    }

    func testPicturesAreMeasuredOnAReducedCopy() {
        XCTAssertEqual(JarvisBackdropRules.measureSize(width: 4000, height: 3000)?.width, 256)
        XCTAssertEqual(JarvisBackdropRules.measureSize(width: 4000, height: 3000)?.height, 192)
        XCTAssertEqual(JarvisBackdropRules.measureSize(width: 100, height: 50)?.width, 100)
        XCTAssertEqual(JarvisBackdropRules.measureSize(width: 1, height: 5000)?.width, 1)
        XCTAssertEqual(JarvisBackdropRules.measureSize(width: 1, height: 5000)?.height, 256)
        XCTAssertNil(JarvisBackdropRules.measureSize(width: 0, height: 10))
    }

    func testVeilOnlyCoversWhereThePictureWouldDrownText() throws {
        // Vectors from backdropVeil in the shared contract. A bright cell, and its neighbours, take the full layer in a
        // dark mode; a dark cell far from one takes none.
        let picture = contrastPicture()
        let grid = try XCTUnwrap(JarvisBackdropRules.toneGrid(rgba: picture.rgba, width: picture.width, height: picture.height))
        XCTAssertEqual(JarvisBackdropRules.veil(of: grid, mode: .dark).alpha, [210, 210, 210, 200, 210, 210, 210, 200])
        XCTAssertEqual(JarvisBackdropRules.veil(of: grid, mode: .light).alpha, [0, 206, 206, 206, 0, 206, 206, 206])
        let gradient = gradientPicture()
        let odd = try XCTUnwrap(JarvisBackdropRules.toneGrid(rgba: gradient.rgba, width: gradient.width, height: gradient.height))
        XCTAssertEqual(JarvisBackdropRules.veil(of: odd, mode: .dark).alpha, [207, 207, 207, 207, 207, 207])
        XCTAssertEqual(JarvisBackdropRules.veil(of: odd, mode: .light).alpha, [205, 205, 202, 205, 205, 202])

        // A dark picture in a dark mode, and a light one in a light mode, are left as they are.
        var dark = [UInt8](repeating: 255, count: 16 * 16 * 4)
        var light = dark
        for pixel in 0..<(16 * 16) {
            dark[pixel * 4] = 20; dark[pixel * 4 + 1] = 18; dark[pixel * 4 + 2] = 17
            light[pixel * 4] = 240; light[pixel * 4 + 1] = 236; light[pixel * 4 + 2] = 232
        }
        let darkGrid = try XCTUnwrap(JarvisBackdropRules.toneGrid(rgba: dark, width: 16, height: 16))
        let lightGrid = try XCTUnwrap(JarvisBackdropRules.toneGrid(rgba: light, width: 16, height: 16))
        XCTAssertEqual(JarvisBackdropRules.veil(of: darkGrid, mode: .dark).alpha, [0, 0, 0, 0])
        XCTAssertEqual(JarvisBackdropRules.veil(of: lightGrid, mode: .light).alpha, [0, 0, 0, 0])
        // A dark picture in a light mode needs a layer close to the one the unmeasured fallback uses, never more.
        let fallback = Int((JarvisBackdropRules.scrimOpacity(mode: .light) * 255).rounded(.up))
        let measured = JarvisBackdropRules.veil(of: darkGrid, mode: .light)
        XCTAssertEqual(measured.alpha, [206, 206, 206, 206])
        XCTAssertLessThanOrEqual(Int(measured.alpha.max() ?? 0), fallback)
    }

    func testVeilKeepsMutedAndFaintTextReadableOnEveryCell() throws {
        let inks: [JarvisThemeMode: (page: [Double], muted: String, faint: String)] = [
            .dark: ([20, 18, 17], "#b6afae", "#918a89"), .light: ([247, 245, 244], "#56524d", "#666e6b"),
        ]
        for picture in [contrastPicture(), gradientPicture()] {
            let grid = try XCTUnwrap(JarvisBackdropRules.toneGrid(rgba: picture.rgba, width: picture.width, height: picture.height))
            for mode in [JarvisThemeMode.dark, .light] {
                let ink = try XCTUnwrap(inks[mode])
                let veil = JarvisBackdropRules.veil(of: grid, mode: mode)
                let worst = mode == .dark ? grid.lightest : grid.darkest
                for cell in 0..<(veil.columns * veil.rows) {
                    let amount = Double(veil.alpha[cell]) / 255
                    let shown = (0..<3).map { channel in
                        (ink.page[channel] * amount + Double(worst[cell * 3 + channel]) * (1 - amount)).rounded()
                    }
                    let hex = String(format: "#%02X%02X%02X", Int(shown[0]), Int(shown[1]), Int(shown[2]))
                    XCTAssertGreaterThanOrEqual(try XCTUnwrap(JarvisBackdropRules.contrastRatio(hex, ink.muted)), 4.5, "\(mode) cell \(cell)")
                    XCTAssertGreaterThanOrEqual(try XCTUnwrap(JarvisBackdropRules.contrastRatio(hex, ink.faint)), 3, "\(mode) cell \(cell)")
                }
            }
        }
    }

    func testPicturesAreRecognisedByTheirBytesNotTheirName() {
        XCTAssertEqual(JarvisBackdropRules.imageType(of: Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])), .png)
        XCTAssertEqual(JarvisBackdropRules.imageType(of: Data([0xFF, 0xD8, 0xFF, 0xE1])), .jpeg)
        XCTAssertEqual(JarvisBackdropRules.imageType(of: Data("RIFF".utf8) + Data([1, 2, 3, 4]) + Data("WEBP".utf8)), .webp)
        for data in [Data(), Data("GIF89a".utf8), Data("<svg xmlns=".utf8), Data("RIFF".utf8) + Data([1, 2, 3, 4]) + Data("WAVE".utf8)] {
            XCTAssertNil(JarvisBackdropRules.imageType(of: data))
        }
        XCTAssertTrue(JarvisBackdropRules.isRevision(revision))
        XCTAssertFalse(JarvisBackdropRules.isRevision(String(revision.dropLast())))
        XCTAssertFalse(JarvisBackdropRules.isRevision(String(repeating: "G", count: 32)))
        XCTAssertTrue(JarvisBackdropRules.isColor("#aBc123"))
        XCTAssertFalse(JarvisBackdropRules.isColor("#aBc12"))
        XCTAssertFalse(JarvisBackdropRules.isColor("aBc123x"))
    }
}
