import Foundation

/// A new task written in plain words ("Renew insurance fri 9"): the day, time and list are picked out of the text and
/// the rest is the title. Repeat phrases are left in the title because tasks cannot repeat yet. A word is only taken
/// when it clearly is a day, a time or a list, so a title like "Buy sun cream", "5 may be enough" or "Log on" stays as
/// typed. The one rule: a weekday or "day month" is a date only with a trigger word directly before it (on, by, due,
/// next, this, until) or a clock time directly after it, and a time is only "H:MM", "9am"/"9:30pm" or "at 9" as the
/// last word.
public struct JarvisTaskQuickAdd: Equatable, Sendable {
    /// What the parser may pick out of the words. A part the owner has set by hand is left out, so its words stay in
    /// the title instead of vanishing.
    public struct Parts: OptionSet, Sendable {
        public let rawValue: Int
        public init(rawValue: Int) { self.rawValue = rawValue }
        public static let date = Parts(rawValue: 1)
        public static let time = Parts(rawValue: 2)
        public static let scope = Parts(rawValue: 4)
        public static let all: Parts = [.date, .time, .scope]
    }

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

    private static let triggers: Set<String> = ["on", "by", "due", "next", "this", "until"]

    private static let months: [String: Int] = [
        "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3, "apr": 4, "april": 4,
        "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7, "aug": 8, "august": 8,
        "sep": 9, "sept": 9, "september": 9, "oct": 10, "october": 10, "nov": 11, "november": 11,
        "dec": 12, "december": 12,
    ]

    public static func parse(_ input: String, today: String, extracting parts: Parts = .all) -> JarvisTaskQuickAdd {
        let words = input.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard let base = date(today) else {
            return JarvisTaskQuickAdd(title: words.joined(separator: " "), due: nil, time: nil, scope: nil)
        }
        let keys = words.map { $0.lowercased().trimmingCharacters(in: .punctuationCharacters) }
        var kept: [String] = []
        var due: String?
        var time: String?
        var scope: VaultTaskScope?
        var index = 0
        while index < words.count {
            if parts.contains(.scope), scope == nil, let found = scopeTag(words[index].lowercased()) {
                scope = found
            } else if parts.contains(.date), due == nil,
                      let found = day(at: index, words: words, keys: keys, base: base) {
                due = found.value
                dropConnector(&kept, before: keys, at: index)
                index += found.count - 1
            } else if parts.contains(.time), time == nil, let value = clock(at: index, words: words, keys: keys) {
                time = value
                dropConnector(&kept, before: keys, at: index)
            } else {
                kept.append(words[index])
            }
            index += 1
        }
        if time != nil, due == nil { due = today }
        return JarvisTaskQuickAdd(title: kept.joined(separator: " "), due: due, time: time, scope: scope)
    }

    /// The trigger word directly before a day or time goes with it; it is cut only when one was taken.
    private static func dropConnector(_ kept: inout [String], before keys: [String], at index: Int) {
        guard index > 0, triggers.contains(keys[index - 1]) || keys[index - 1] == "at",
              kept.last?.lowercased().trimmingCharacters(in: .punctuationCharacters) == keys[index - 1] else { return }
        kept.removeLast()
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

    /// The day written at `index` and how many words it takes.
    private static func day(at index: Int, words: [String], keys: [String], base: Date) -> (value: String, count: Int)? {
        let key = keys[index]
        let found: (value: String, count: Int)
        if let value = relativeDay(key, base: base) {
            // "today" and "tomorrow" are clear on their own; a weekday word needs a trigger or a time.
            found = (value, 1)
            if weekdays[key] != nil, !isDated(index, count: 1, keys: keys) { return nil }
        } else {
            guard let dayNumber = Int(key), (1...31).contains(dayNumber), index + 1 < keys.count,
                  let month = months[keys[index + 1]] else { return nil }
            // A year after the month belongs to the date.
            if index + 2 < keys.count, keys[index + 2].count == 4, let year = Int(keys[index + 2]), (2000...2100).contains(year) {
                guard let value = explicit(day: dayNumber, month: month, year: year) else { return nil }
                found = (value, 3)
            } else {
                guard let value = resolve(day: dayNumber, month: month, base: base) else { return nil }
                found = (value, 2)
            }
            if !isDated(index, count: found.count, keys: keys) { return nil }
        }
        return found
    }

    /// A trigger word directly before the date, or a clock time directly after it.
    private static func isDated(_ index: Int, count: Int, keys: [String]) -> Bool {
        if index > 0, triggers.contains(keys[index - 1]) { return true }
        return isTimeAhead(index + count, keys: keys)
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

    private static func explicit(day: Int, month: Int, year: Int) -> String? {
        guard let value = calendar.date(from: DateComponents(year: year, month: month, day: day)),
              calendar.component(.day, from: value) == day, calendar.component(.month, from: value) == month
        else { return nil }
        return string(value)
    }

    /// The next time the day falls on or after today.
    private static func resolve(day: Int, month: Int, base: Date) -> String? {
        let year = calendar.component(.year, from: base)
        for candidate in [year, year + 1] {
            guard let text = explicit(day: day, month: month, year: candidate), let value = date(text) else { continue }
            if value >= base { return text }
        }
        return nil
    }

    /// The time written at `index`: "9:30", "09:00", "9am" or "9:30pm" anywhere, or a bare hour right after "at" as the
    /// last word ("Call at 9"). "Look at 3 options" and "Look at 3 #work" stay titles.
    private static func clock(at index: Int, words: [String], keys: [String]) -> String? {
        if let value = clock(keys[index], allowsBare: false) { return value }
        guard index > 0, keys[index - 1] == "at", index == words.count - 1 else { return nil }
        return clock(keys[index], allowsBare: true)
    }

    /// A clock time at `index`, or "at 9" as the last words.
    private static func isTimeAhead(_ index: Int, keys: [String]) -> Bool {
        guard index < keys.count else { return false }
        if clock(keys[index], allowsBare: false) != nil { return true }
        return keys[index] == "at" && index + 2 == keys.count && clock(keys[index + 1], allowsBare: true) != nil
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
