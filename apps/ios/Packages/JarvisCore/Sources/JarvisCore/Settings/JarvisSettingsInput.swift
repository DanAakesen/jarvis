import Foundation

/// What a person types into a Settings field, and why a typed value is not accepted. Pure, so it can be tested.
public enum JarvisSettingsInput {
    public enum Problem: Equatable, Sendable {
        case tooLong(limit: Int)
        case empty
        case controlCharacters
        case outerSpaces
        case owner
        case repository
        case branch
        case rejected
    }

    /// Reads a typed number and never guesses. It accepts an optional minus, digits, and at most one decimal
    /// separator (a comma or a dot) followed by one or two digits: `2,5`, `2.5`, `0,25`, `-3`. A grouping separator
    /// or an inner space (`1.000`, `1,000`, `1 000`, `2 5`) is refused, because it could mean two different numbers.
    /// Leading and trailing spaces are trimmed. An integer field takes digits only.
    public static func number(from text: String, integer: Bool = false) -> Double? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var body = Substring(trimmed)
        var negative = false
        if !integer, body.first == "-" {
            negative = true
            body = body.dropFirst()
        }
        let digit: (Character) -> Bool = { ("0"..."9").contains($0) && $0.isASCII }
        let parts = body.split(omittingEmptySubsequences: false) { $0 == "." || $0 == "," }
        guard let whole = parts.first, !whole.isEmpty, whole.allSatisfy(digit) else { return nil }
        var fraction = Substring("")
        switch parts.count {
        case 1:
            break
        case 2:
            guard !integer, (1...2).contains(parts[1].count), parts[1].allSatisfy(digit) else { return nil }
            fraction = parts[1]
        default:
            return nil
        }
        guard let value = Double(fraction.isEmpty ? String(whole) : "\(whole).\(fraction)"), value.isFinite else { return nil }
        return negative ? -value : value
    }

    /// The value a number field sends: a whole number for an integer field, otherwise a plain number.
    public static func value(from text: String, integer: Bool) -> JarvisSettingsValue? {
        guard let number = number(from: text, integer: integer) else { return nil }
        if integer { return Int(exactly: number).map { .integer($0) } }
        return .number(number)
    }

    /// The number the way the device writes it: no grouping, at most two decimals.
    public static func display(_ value: Double, locale: Locale = .current) -> String {
        let formatter = NumberFormatter()
        formatter.locale = locale
        formatter.numberStyle = .decimal
        formatter.usesGroupingSeparator = false
        formatter.maximumFractionDigits = 2
        formatter.minimumFractionDigits = 0
        return formatter.string(from: NSNumber(value: value)) ?? String(value)
    }

    /// Why the text for `path` is not accepted, or nil when it is. Each case has its own wording in the app.
    public static func problem(path: String, value: JarvisSettingsValue) -> Problem? {
        guard let patch = JarvisSettingsSaveModel.patch(path, value),
              (try? JarvisSettingsLogic.validateSettingsPatch(patch)) == nil,
              case .string(let text) = value else { return nil }
        let limit = Self.limit(for: path)
        if text.utf16.count > limit { return .tooLong(limit: limit) }
        let mustHaveText = ["newProjects.owner", "newProjects.templatesRepository", "newProjects.defaultBranch"]
        if text.isEmpty, mustHaveText.contains(path) { return .empty }
        if text.unicodeScalars.contains(where: { $0.value < 0x20 && $0 != "\n" && $0 != "\r" && $0 != "\t" }) {
            return .controlCharacters
        }
        switch path {
        case "location.city": return .outerSpaces
        case "newProjects.owner": return .owner
        case "newProjects.templatesRepository": return .repository
        case "newProjects.defaultBranch": return .branch
        default: return .rejected
        }
    }

    private static func limit(for path: String) -> Int {
        switch path {
        case "identity.description", "aboutMe.text": 3_000
        case "newProjects.owner": 39
        case "newProjects.templatesRepository": 140
        case "newProjects.defaultBranch": 255
        case "location.city": 100
        case "calendar.workMirrorEmail": 254
        default: 2_000
        }
    }
}
