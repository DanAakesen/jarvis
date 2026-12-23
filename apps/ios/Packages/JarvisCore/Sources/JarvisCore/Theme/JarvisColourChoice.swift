import Foundation

/// A colour as the picker holds it: hue in degrees, saturation and brightness in percent. They are kept unrounded
/// so every `#RRGGBB` survives the round trip, and grey, black and white keep their hue while a slider moves.
public struct JarvisHSB: Equatable, Sendable {
    public var hue: Double
    public var saturation: Double
    public var brightness: Double

    public init(hue: Double, saturation: Double, brightness: Double) {
        func clamp(_ value: Double, _ top: Double) -> Double { min(top, max(0, value.isFinite ? value : 0)) }
        self.hue = clamp(hue, 360)
        self.saturation = clamp(saturation, 100)
        self.brightness = clamp(brightness, 100)
    }

    /// Reads `#RRGGBB` or `RRGGBB` and nothing else.
    public init?(hex: String) {
        guard let hex = JarvisColourChoice.normalised(hex), let colour = JarvisRGBA(hex: hex) else { return nil }
        let peak = max(colour.red, colour.green, colour.blue)
        let span = peak - min(colour.red, colour.green, colour.blue)
        var turn = 0.0
        if span > 0 {
            if peak == colour.red { turn = ((colour.green - colour.blue) / span).truncatingRemainder(dividingBy: 6) }
            else if peak == colour.green { turn = (colour.blue - colour.red) / span + 2 }
            else { turn = (colour.red - colour.green) / span + 4 }
        }
        self.init(hue: (turn * 60 + 360).truncatingRemainder(dividingBy: 360),
                  saturation: peak > 0 ? span / peak * 100 : 0, brightness: peak * 100)
    }

    public var hex: String {
        let value = brightness / 100, chroma = value * saturation / 100
        func channel(_ offset: Double) -> Double {
            let k = (offset + hue / 60).truncatingRemainder(dividingBy: 6)
            return value - chroma * max(0, min(k, 4 - k, 1))
        }
        return JarvisRGBA(red: channel(5), green: channel(3), blue: channel(1)).hex
    }
}

/// The quick picks and the rules the colour picker shares between its screens.
public enum JarvisColourChoice {
    public struct Swatch: Equatable, Sendable {
        public let name: String
        public let hex: String
    }

    public static let neutrals = [
        Swatch(name: "Black", hex: "#000000"), Swatch(name: "Dark grey", hex: "#333333"),
        Swatch(name: "Grey", hex: "#808080"), Swatch(name: "Light grey", hex: "#CCCCCC"),
        Swatch(name: "White", hex: "#FFFFFF"),
    ]

    public static let colours = [
        Swatch(name: "Red", hex: "#EF5356"), Swatch(name: "Orange", hex: "#FFB45C"),
        Swatch(name: "Yellow", hex: "#E4B21A"), Swatch(name: "Green", hex: "#21AD73"),
        Swatch(name: "Teal", hex: "#14CBA5"), Swatch(name: "Blue", hex: "#629DFD"),
    ]

    /// `#RRGGBB` from typed text, with or without the `#`; nil for anything else.
    public static func normalised(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let digits = trimmed.hasPrefix("#") ? trimmed.dropFirst() : trimmed[...]
        guard digits.count == 6, digits.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return nil }
        return "#" + digits.uppercased()
    }
}
