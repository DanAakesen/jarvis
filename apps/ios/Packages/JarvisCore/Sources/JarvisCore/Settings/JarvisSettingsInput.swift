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

    /// Reads a typed number. Both `2.5` and `2,5` are accepted whatever the device locale is; when both kinds of
    /// separator appear, the last one is the decimal separator and the other one groups thousands.
    public static func number(from text: String) -> Double? {
        var digits = text.trimmingCharacters(in: .whitespacesAndNewlines)
        digits.removeAll { $0 == " " || $0 == "\u{00A0}" || $0 == "\u{202F}" || $0 == "'" }
        guard !digits.isEmpty, digits.allSatisfy({ "0123456789.,-".contains($0) }) else { return nil }
        let dots = digits.filter { $0 == "." }.count
        let commas = digits.filter { $0 == "," }.count
        switch (dots, commas) {
        case (0, 0):
            break
        case (1, 0):
            break
        case (0, 1):
            digits = digits.replacingOccurrences(of: ",", with: ".")
        case (_, _) where dots > 0 && commas > 0:
            guard let lastDot = digits.lastIndex(of: "."), let lastComma = digits.lastIndex(of: ",") else { return nil }
            let decimal: Character = lastDot > lastComma ? "." : ","
            let group: Character = decimal == "." ? "," : "."
            guard digits.filter({ $0 == decimal }).count == 1 else { return nil }
            digits.removeAll { $0 == group }
            digits = digits.replacingOccurrences(of: ",", with: ".")
        default:
            return nil
        }
        guard digits.filter({ $0 == "-" }).count <= 1, digits.firstIndex(of: "-").map({ $0 == digits.startIndex }) ?? true,
              let value = Double(digits), value.isFinite else { return nil }
        return value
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
        default: 2_000
        }
    }
}
