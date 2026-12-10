import Foundation

/// A new task written in plain words ("Renew insurance fri 9"): the day, time and list are picked out of the text and
/// the rest is the title. Repeat phrases are left in the title because tasks cannot repeat yet.
public struct JarvisTaskQuickAdd: Equatable, Sendable {
    public let title: String
    /// `yyyy-MM-dd`.
    public let due: String?
    /// `HH:mm`; a time without a day means today.
    public let time: String?
    /// Only set by `#work`, `#personal`, `@work` or `@personal`.
    public let scope: VaultTaskScope?

    private static let calendar: Calendar = {
        var value = Calendar(identifier: .gregorian)
        value.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
        return value
    }()

    private static let weekdays: [String: Int] = [
        "sun": 1, "sunday": 1, "mon": 2, "monday": 2, "tue": 3, "tues": 3, "tuesday": 3,
        "wed": 4, "wednesday": 4, "thu": 5, "thur": 5, "thurs": 5, "thursday": 5,
        "fri": 6, "friday": 6, "sat": 7, "saturday": 7,
    ]

    private static let months: [String: Int] = [
        "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3, "apr": 4, "april": 4,
        "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7, "aug": 8, "august": 8,
        "sep": 9, "sept": 9, "september": 9, "oct": 10, "october": 10, "nov": 11, "november": 11,
        "dec": 12, "december": 12,
    ]

    private static let dangling: Set<String> = ["on", "at", "by", "due"]

    public static func parse(_ input: String, today: String) -> JarvisTaskQuickAdd {
        let words = input.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard let base = date(today) else {
            return JarvisTaskQuickAdd(title: words.joined(separator: " "), due: nil, time: nil, scope: nil)
        }
        var kept: [String] = []
        var due: String?
        var time: String?
        var scope: VaultTaskScope?
        var previousWasDate = false
        var index = 0
        while index < words.count {
            let word = words[index]
            let key = word.lowercased().trimmingCharacters(in: .punctuationCharacters)
            var consumedDate = false
            if let found = scopeTag(word.lowercased()), scope == nil {
                scope = found
            } else if due == nil, let day = relativeDay(key, base: base) {
                due = day
                consumedDate = true
            } else if due == nil, let day = Int(key), (1...31).contains(day), index + 1 < words.count,
                      let month = months[words[index + 1].lowercased().trimmingCharacters(in: .punctuationCharacters)],
                      let resolved = resolve(day: day, month: month, base: base) {
                due = resolved
                consumedDate = true
                index += 1
            } else if time == nil, key == "at", index + 1 < words.count,
                      let value = clock(words[index + 1].lowercased().trimmingCharacters(in: .punctuationCharacters),
                                        allowsBare: true) {
                time = value
                index += 1
            } else if time == nil, let value = clock(key, allowsBare: previousWasDate) {
                time = value
            } else {
                kept.append(word)
            }
            previousWasDate = consumedDate
            index += 1
        }
        while let last = kept.last, dangling.contains(last.lowercased()) { kept.removeLast() }
        if time != nil, due == nil { due = today }
        return JarvisTaskQuickAdd(title: kept.joined(separator: " "), due: due, time: time, scope: scope)
    }

    private static func scopeTag(_ word: String) -> VaultTaskScope? {
        switch word {
        case "#work", "@work": .work
        case "#personal", "@personal": .personal
        default: nil
        }
    }

    private static func date(_ value: String) -> Date? {
        let parts = value.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }

    private static func string(_ value: Date) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: value)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    private static func relativeDay(_ key: String, base: Date) -> String? {
        switch key {
        case "today": return string(base)
        case "tomorrow", "tmrw": return calendar.date(byAdding: .day, value: 1, to: base).map(string)
        default:
            guard let target = weekdays[key] else { return nil }
            let current = calendar.component(.weekday, from: base)
            var delta = (target - current + 7) % 7
            if delta == 0 { delta = 7 }
            return calendar.date(byAdding: .day, value: delta, to: base).map(string)
        }
    }

    /// The next time the day falls on or after today.
    private static func resolve(day: Int, month: Int, base: Date) -> String? {
        let year = calendar.component(.year, from: base)
        for candidate in [year, year + 1] {
            let components = DateComponents(year: candidate, month: month, day: day)
            guard let value = calendar.date(from: components),
                  calendar.component(.day, from: value) == day, calendar.component(.month, from: value) == month
            else { continue }
            if value >= base { return string(value) }
        }
        return nil
    }

    /// "9:30", "09:00", "9am" and "9:30pm"; a bare "9" only when `allowsBare`.
    private static func clock(_ key: String, allowsBare: Bool) -> String? {
        var body = key
        var meridiem: String?
        for suffix in ["am", "pm"] where body.hasSuffix(suffix) {
            meridiem = suffix
            body.removeLast(2)
        }
        let parts = body.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        guard (1...2).contains(parts.count), parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }),
              var hour = Int(parts[0]) else { return nil }
        var minute = 0
        if parts.count == 2 {
            guard parts[1].count == 2, let value = Int(parts[1]) else { return nil }
            minute = value
        } else if meridiem == nil, !allowsBare {
            return nil
        }
        if let meridiem {
            guard (1...12).contains(hour) else { return nil }
            hour = hour % 12 + (meridiem == "pm" ? 12 : 0)
        }
        guard (0...23).contains(hour), (0...59).contains(minute) else { return nil }
        return String(format: "%02d:%02d", hour, minute)
    }
}
