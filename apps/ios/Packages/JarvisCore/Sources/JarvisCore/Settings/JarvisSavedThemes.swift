import Foundation

/// One entry of `appearance.themes`: a named look the owner saved. An entry whose id is a built-in id (`orange`,
/// `red`, `teal`, `blue`) is the owner's edited version of that built-in theme. The server stores the list as given
/// and never copies its values into the flat keys; selecting a theme writes the flat keys and `theme-id` together.
public struct JarvisSavedTheme: Equatable, Sendable, Identifiable {
    public let id: String
    public var name: String
    public var values: [String: JarvisSettingsValue]

    /// The look keys a theme may carry (`appearanceThemeValueKeys` in the shared contract).
    public static let valueKeys = [
        "accent", "accent-secondary", "card-glow", "card-glow-color",
        "gradient", "frost", "glass", "glow", "radius", "background", "app-icon",
    ]
    public static let maximumCount = 24
    public static let maximumNameLength = 40
    public static let maximumIDLength = 40

    public init(id: String, name: String, values: [String: JarvisSettingsValue]) {
        self.id = id
        self.name = Self.cleanName(name)
        self.values = values.filter { Self.valueKeys.contains($0.key) }
    }

    /// A name as the server counts it: control characters (tabs, new lines) removed, trimmed, and at most 40 Unicode
    /// scalars.
    public static func cleanName(_ name: String) -> String {
        let visible = name.unicodeScalars.filter { $0.properties.generalCategory != .control }
        let trimmed = String(String.UnicodeScalarView(visible)).trimmingCharacters(in: .whitespacesAndNewlines)
        let limited = String(String.UnicodeScalarView(trimmed.unicodeScalars.prefix(maximumNameLength)))
        return limited.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func isValidName(_ name: String) -> Bool {
        !name.unicodeScalars.contains { $0.properties.generalCategory == .control }
            && name.unicodeScalars.count <= maximumNameLength
            && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Reads one stored entry; anything that does not match the contract is skipped.
    public init?(_ value: JarvisSettingsValue) {
        guard case .object(let fields) = value, let id = fields["id"]?.stringValue, Self.isValidID(id),
              let name = fields["name"]?.stringValue, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              case .object(let values)? = fields["values"] else { return nil }
        self.init(id: id, name: name, values: values)
    }

    public var settingsValue: JarvisSettingsValue {
        .object(["id": .string(id), "name": .string(name), "values": .object(values)])
    }

    /// The built-in theme this entry edits, if its id is a built-in id.
    public var builtIn: JarvisThemeID? { JarvisThemeLibrary.builtIn(id) }

    public var primaryHex: String? { values["accent"]?.stringValue.flatMap(JarvisRGBA.init(hex:))?.hex }
    public var secondaryHex: String? { values["accent-secondary"]?.stringValue.flatMap(JarvisRGBA.init(hex:))?.hex }

    public static func isValidID(_ id: String) -> Bool {
        (1...maximumIDLength).contains(id.count)
            && id.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_") }
    }
}

/// The theme rules both apps share: which theme is selected, what selecting one writes, and how the list is edited.
public enum JarvisThemeLibrary {
    public static let builtInIDs: [JarvisThemeID] = [.orange, .red, .teal, .blue]

    public static func builtIn(_ id: String?) -> JarvisThemeID? {
        guard let id = id?.lowercased() else { return nil }
        return builtInIDs.first { $0.rawValue == id }
    }

    /// The `app-icon` value for a built-in theme. Blue is written as `blue`; a stored `violet` (older builds) reads
    /// as Blue.
    public static func iconSetting(_ theme: JarvisThemeID) -> String? {
        theme == .custom ? nil : theme.rawValue
    }

    public static func normalizedIcon(_ value: String?) -> String? {
        guard let value = value?.lowercased() else { return nil }
        if value == "violet" { return "blue" }
        return Self.builtIn(value)?.rawValue
    }

    /// Reads `appearance.themes`, skipping malformed entries and anything past the limit.
    public static func themes(_ value: JarvisSettingsValue?) -> [JarvisSavedTheme] {
        guard case .array(let entries)? = value else { return [] }
        var seen = Set<String>()
        var result: [JarvisSavedTheme] = []
        for entry in entries {
            guard let theme = JarvisSavedTheme(entry), seen.insert(theme.id.lowercased()).inserted else { continue }
            result.append(theme)
            if result.count == JarvisSavedTheme.maximumCount { break }
        }
        return result
    }

    public static func encode(_ themes: [JarvisSavedTheme]) -> JarvisSettingsValue {
        .array(themes.prefix(JarvisSavedTheme.maximumCount).map(\.settingsValue))
    }

    /// The owner's own themes, without edited built-ins, in their saved order.
    public static func customThemes(_ themes: [JarvisSavedTheme]) -> [JarvisSavedTheme] {
        themes.filter { $0.builtIn == nil }
    }

    public static func entry(_ id: String, in themes: [JarvisSavedTheme]) -> JarvisSavedTheme? {
        themes.first { $0.id.lowercased() == id.lowercased() }
    }

    /// Everything a selection writes in one save: `theme-id`, both colours explicitly and every other look value the
    /// theme carries. Colours or an icon the theme lacks are the built-in theme's own, or Orange's for a saved
    /// theme, so the flat keys never keep the previous theme's colour. Nil when the id is neither built in nor in the
    /// list.
    public static func selectionFields(_ id: String, themes: [JarvisSavedTheme]) -> [String: JarvisSettingsValue]? {
        let saved = entry(id, in: themes)
        let builtIn = Self.builtIn(id)
        guard saved != nil || builtIn != nil else { return nil }
        var fields: [String: JarvisSettingsValue] = [:]
        let base = builtIn ?? JarvisThemeID.orange
        if let pair = base.storedPair {
            fields["accent"] = .string(pair.primary)
            fields["accent-secondary"] = .string(pair.secondary)
            if let icon = iconSetting(base) { fields["app-icon"] = .string(icon) }
        }
        for (key, value) in saved?.values ?? [:] where value != .null || key == "card-glow-color" {
            if key == "app-icon" {
                if let icon = normalizedIcon(value.stringValue) { fields[key] = .string(icon) }
            } else {
                fields[key] = value
            }
        }
        fields["theme-id"] = .string(saved?.id ?? builtIn?.rawValue ?? id)
        return fields
    }

    /// The theme to draw. A built-in id whose stored colours are its own pair uses the design's table for that theme;
    /// any other selected theme is derived from the stored colours. Without a `theme-id` (older clients) the theme
    /// is read from the colours as before.
    public static func selection(themeID: String?, primary: String?, secondary: String?) -> JarvisThemeSelection {
        guard let themeID, !themeID.isEmpty else {
            return JarvisThemeSelection(storedPrimary: primary, storedSecondary: secondary)
        }
        let first = primary.flatMap(JarvisRGBA.init(hex:))?.hex
        let second = secondary.flatMap(JarvisRGBA.init(hex:))?.hex
        if let builtIn = Self.builtIn(themeID), let pair = builtIn.storedPair {
            if first == nil || (first == pair.primary && (second == nil || second == pair.secondary)) {
                return JarvisThemeSelection(id: builtIn)
            }
        }
        guard let first else { return JarvisThemeSelection(id: Self.builtIn(themeID) ?? .orange) }
        return JarvisThemeSelection(customPrimary: first, secondary: second ?? JarvisThemeSelection.standard.secondaryHex)
    }

    /// The swatch selected in the picker: the stored `theme-id`, or for older data the built-in theme the colours mean.
    public static func selectedID(themeID: String?, primary: String?, secondary: String?, themes: [JarvisSavedTheme]) -> String? {
        if let themeID, !themeID.isEmpty {
            if let saved = entry(themeID, in: themes) { return saved.builtIn?.rawValue ?? saved.id }
            return Self.builtIn(themeID)?.rawValue
        }
        let guess = JarvisThemeSelection(storedPrimary: primary, storedSecondary: secondary)
        return guess.id == .custom ? nil : guess.id.rawValue
    }

    /// Adds or replaces one theme (matched by id, ignoring case). A new theme past the limit is refused.
    public static func saving(_ theme: JarvisSavedTheme, in themes: [JarvisSavedTheme]) -> [JarvisSavedTheme]? {
        var result = themes
        if let index = result.firstIndex(where: { $0.id.lowercased() == theme.id.lowercased() }) {
            result[index] = theme
            return result
        }
        guard result.count < JarvisSavedTheme.maximumCount else { return nil }
        result.append(theme)
        return result
    }

    public static func removing(_ id: String, from themes: [JarvisSavedTheme]) -> [JarvisSavedTheme] {
        themes.filter { $0.id.lowercased() != id.lowercased() }
    }

    /// A new id that another device cannot also pick: `theme-` and 8 random lowercase hex digits.
    public static func newID(existing themes: [JarvisSavedTheme]) -> String {
        let taken = Set(themes.map { $0.id.lowercased() })
        while true {
            let id = "theme-" + String(format: "%08x", UInt32.random(in: .min ... .max))
            if !taken.contains(id) { return id }
        }
    }

    /// The owner's edits applied to a list, in order. A new theme past the limit is skipped.
    public static func applying(_ operations: [JarvisThemeOperation], to themes: [JarvisSavedTheme]) -> [JarvisSavedTheme] {
        operations.reduce(themes) { list, operation in
            switch operation {
            case .upsert(let theme): saving(theme, in: list) ?? list
            case .remove(let id): removing(id, from: list)
            }
        }
    }
}

/// One edit of the saved themes. The phone keeps edits, not a whole list, and applies them to the server's latest
/// list right before it saves, so a theme saved on the desktop in the meantime is kept.
public enum JarvisThemeOperation: Equatable, Sendable, Codable {
    case upsert(JarvisSavedTheme)
    case remove(String)

    private enum CodingKeys: String, CodingKey { case upsert, remove }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        if let id = try values.decodeIfPresent(String.self, forKey: .remove) {
            self = .remove(id)
        } else if let theme = JarvisSavedTheme(try values.decode(JarvisSettingsValue.self, forKey: .upsert)) {
            self = .upsert(theme)
        } else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Invalid theme"))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .upsert(let theme): try values.encode(theme.settingsValue, forKey: .upsert)
        case .remove(let id): try values.encode(id, forKey: .remove)
        }
    }
}
