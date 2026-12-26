import Foundation

/// A value-only editor for Google Calendar recurrence rules. Provider rules are preserved until the user edits them.
public struct JarvisCalendarRecurrenceDraft: Equatable, Sendable, Codable {
    public enum Choice: String, CaseIterable, Identifiable, Sendable, Codable {
        case never, daily, weekly, monthly, yearly, other
        public var id: String { rawValue }
    }

    public enum End: String, CaseIterable, Identifiable, Sendable, Codable {
        case never, onDate, afterCount, other
        public var id: String { rawValue }
    }

    public private(set) var choice: Choice = .never
    public private(set) var interval = 1
    public private(set) var end: End = .never
    public private(set) var until: Date?
    public private(set) var count = 10
    public private(set) var weekdays: [Int] = []
    public private(set) var hasCustomWeekdayClauses = false
    public private(set) var weekdaysEdited = false
    public private(set) var wasEdited = false
    private var originalRules: [String] = []
    private var originalChoice: Choice = .never
    private var originalWeekdays: [Int] = []
    private var originalHasCustomWeekdayClauses = false
    private var frequencyEdited = false
    private var intervalEdited = false
    public private(set) var endEdited = false

    // Older restored drafts can contain an interval edit rebased against an empty occurrence rule.
    var implicitRemoval: Bool { choice == .never && wasEdited && !frequencyEdited }

    public var unitName: String {
        switch choice {
        case .daily: "day"
        case .weekly: "week"
        case .monthly: "month"
        case .yearly: "year"
        default: "interval"
        }
    }

    public var unitNamePlural: String { unitName + "s" }

    public init() {}

    public init(rules: [String], anchor: Date, calendar: Calendar) {
        originalRules = rules
        guard let rule = rules.first(where: { $0.uppercased().hasPrefix("RRULE:") }) else {
            choice = rules.isEmpty ? .never : .other
            originalChoice = choice
            until = calendar.startOfDay(for: anchor)
            weekdays = [calendar.component(.weekday, from: anchor)]
            originalWeekdays = weekdays
            return
        }
        let attributes = Self.attributes(rule)
        switch attributes["FREQ"]?.uppercased() {
        case "DAILY": choice = .daily
        case "WEEKLY": choice = .weekly
        case "MONTHLY": choice = .monthly
        case "YEARLY": choice = .yearly
        default: choice = .other
        }
        originalChoice = choice
        weekdays = [calendar.component(.weekday, from: anchor)]
        interval = max(1, min(99, Int(attributes["INTERVAL"] ?? "1") ?? 1))
        if choice == .weekly, let rawDays = attributes["BYDAY"] {
            let parsed = rawDays.split(separator: ",").compactMap { Self.weekdayNumber(String($0)) }
            if parsed.count == rawDays.split(separator: ",").count, !parsed.isEmpty {
                weekdays = Array(Set(parsed)).sorted { Self.weekdayOrder($0) < Self.weekdayOrder($1) }
            } else {
                hasCustomWeekdayClauses = true
            }
        }
        originalWeekdays = weekdays
        originalHasCustomWeekdayClauses = hasCustomWeekdayClauses
        if let rawUntil = attributes["UNTIL"], let parsed = Self.parseDate(rawUntil, calendar: calendar) {
            end = .onDate
            until = parsed
        } else if let rawCount = attributes["COUNT"], let parsed = Int(rawCount) {
            end = .afterCount
            count = max(1, min(999, parsed))
        } else if attributes["UNTIL"] != nil || attributes["COUNT"] != nil {
            end = .other
        } else {
            end = .never
        }
        if until == nil { until = calendar.startOfDay(for: anchor) }
    }

    public mutating func choose(_ next: Choice) {
        guard next != choice else { return }
        choice = next
        frequencyEdited = true
        wasEdited = true
    }

    public mutating func choose(_ next: Choice, anchor: Date, calendar: Calendar) {
        let changed = next != choice
        choose(next)
        if changed, next == .weekly {
            if next == originalChoice {
                weekdays = originalWeekdays
                hasCustomWeekdayClauses = originalHasCustomWeekdayClauses
            } else {
                weekdays = [calendar.component(.weekday, from: anchor)]
                hasCustomWeekdayClauses = false
            }
            weekdaysEdited = false
        }
    }

    public mutating func setInterval(_ value: Int) {
        interval = min(99, max(1, value))
        intervalEdited = true
        wasEdited = true
    }

    public mutating func setEnd(_ value: End) {
        end = value
        endEdited = true
        wasEdited = true
    }

    /// Picks a valid displayed final date when switching an unbounded recurrence to an end-date rule.
    public mutating func setEnd(_ value: End, anchor: Date, calendar: Calendar) {
        if value == .onDate, until == nil {
            setUntil(anchor, calendar: calendar)
        }
        setEnd(value)
    }

    public mutating func setUntil(_ value: Date, calendar: Calendar) {
        until = calendar.startOfDay(for: value)
        endEdited = true
        wasEdited = true
    }

    public mutating func setCount(_ value: Int) {
        count = min(999, max(1, value))
        endEdited = true
        wasEdited = true
    }

    /// Once the write succeeds only changes made during that write are still local.
    /// In particular, keeping a newer interval must not also keep an already-saved end.
    mutating func keepChanges(after sent: Self) {
        frequencyEdited = frequencyEdited && choice != sent.choice
        intervalEdited = intervalEdited && interval != sent.interval
        weekdaysEdited = weekdaysEdited && (weekdays != sent.weekdays || hasCustomWeekdayClauses != sent.hasCustomWeekdayClauses)
        endEdited = endEdited && (end != sent.end || until != sent.until || count != sent.count)
        wasEdited = frequencyEdited || intervalEdited || weekdaysEdited || endEdited
    }

    /// Rebase an edited draft on the provider's latest rule while retaining only fields the owner changed.
    public mutating func rebase(rules: [String], anchor: Date, calendar: Calendar) {
        let latest = Self(rules: rules, anchor: anchor, calendar: calendar)
        let editedChoice = choice
        let editedInterval = interval
        let editedEnd = end
        let editedUntil = until
        let editedCount = count
        let editedWeekdays = weekdays
        let editedCustomWeekdays = hasCustomWeekdayClauses
        let editedState = wasEdited

        originalRules = latest.originalRules
        originalChoice = latest.originalChoice
        originalWeekdays = latest.originalWeekdays
        originalHasCustomWeekdayClauses = latest.originalHasCustomWeekdayClauses
        choice = frequencyEdited ? editedChoice : latest.choice
        interval = intervalEdited ? editedInterval : latest.interval
        end = endEdited ? editedEnd : latest.end
        until = endEdited ? editedUntil : latest.until
        count = endEdited ? editedCount : latest.count
        weekdays = weekdaysEdited ? editedWeekdays : latest.weekdays
        hasCustomWeekdayClauses = weekdaysEdited ? editedCustomWeekdays : latest.hasCustomWeekdayClauses
        wasEdited = editedState
    }

    public mutating func setWeekdays(_ values: [Int]) {
        let selected = Array(Set(values.filter { (1...7).contains($0) }))
            .sorted { Self.weekdayOrder($0) < Self.weekdayOrder($1) }
        guard !selected.isEmpty, selected != weekdays else { return }
        weekdays = selected
        hasCustomWeekdayClauses = false
        weekdaysEdited = true
        wasEdited = true
    }

    public mutating func replaceCustomWeekdays() {
        guard choice == .weekly, hasCustomWeekdayClauses else { return }
        hasCustomWeekdayClauses = false
        weekdaysEdited = true
        wasEdited = true
    }

    public func valid(anchor: Date, calendar: Calendar) -> Bool {
        guard choice != .never, choice != .other, end == .onDate else { return true }
        guard let until else { return false }
        return calendar.startOfDay(for: until) >= calendar.startOfDay(for: anchor)
    }

    /// `nil` means leave provider recurrence untouched; an empty array explicitly clears a master rule.
    public func payload(allDay: Bool, calendar: Calendar, convertingDateKind: Bool = false) -> [String]? {
        let rewritesEnd = endEdited || (convertingDateKind && end == .onDate)
        guard wasEdited || rewritesEnd else { return nil }
        guard choice != .never else { return [] }
        guard choice != .other else { return nil }

        let ruleIndex = originalRules.firstIndex(where: { $0.uppercased().hasPrefix("RRULE:") })
        var attributes = ruleIndex.map { Self.attributes(originalRules[$0]) } ?? [:]
        if rewritesEnd, end != .other {
            attributes.removeValue(forKey: "COUNT")
            attributes.removeValue(forKey: "UNTIL")
            if end == .onDate, let until {
                attributes["UNTIL"] = Self.untilValue(until, allDay: allDay, calendar: calendar)
            } else if end == .afterCount {
                attributes["COUNT"] = String(count)
            }
        }
        if choice != originalChoice {
            for key in attributes.keys.filter({ $0.hasPrefix("BY") }) {
                attributes.removeValue(forKey: key)
            }
        }
        attributes["FREQ"] = choice.rawValue.uppercased()
        if intervalEdited {
            if interval == 1 { attributes.removeValue(forKey: "INTERVAL") }
            else { attributes["INTERVAL"] = String(interval) }
        }
        if choice == .weekly, weekdaysEdited {
            attributes["BYDAY"] = weekdays.map(Self.weekdayCode).joined(separator: ",")
        }
        let order = ["FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYMONTH", "COUNT", "UNTIL", "WKST"]
        let ordered = order.compactMap { key in attributes[key].map { "\(key)=\($0)" } }
        let extras = attributes.keys.filter { !order.contains($0) }.sorted().compactMap { key in attributes[key].map { "\(key)=\($0)" } }
        let updatedRule = "RRULE:" + (ordered + extras).joined(separator: ";")
        var result = originalRules
        if let ruleIndex { result[ruleIndex] = updatedRule }
        else { result.insert(updatedRule, at: 0) }
        return result
    }

    private static func attributes(_ rule: String) -> [String: String] {
        let prefixLength = rule.firstIndex(of: ":").map { rule.distance(from: rule.startIndex, to: $0) + 1 } ?? 0
        var output: [String: String] = [:]
        for component in rule.dropFirst(prefixLength).split(separator: ";") {
            let parts = component.split(separator: "=", maxSplits: 1).map(String.init)
            if parts.count == 2 { output[parts[0].uppercased()] = parts[1] }
        }
        return output
    }

    private static func weekdayNumber(_ code: String) -> Int? {
        switch code.uppercased() {
        case "SU": 1
        case "MO": 2
        case "TU": 3
        case "WE": 4
        case "TH": 5
        case "FR": 6
        case "SA": 7
        default: nil
        }
    }

    private static func weekdayCode(_ day: Int) -> String {
        switch day {
        case 1: "SU"
        case 2: "MO"
        case 3: "TU"
        case 4: "WE"
        case 5: "TH"
        case 6: "FR"
        case 7: "SA"
        default: "MO"
        }
    }

    private static func weekdayOrder(_ day: Int) -> Int { day == 1 ? 7 : day - 1 }

    private static func parseDate(_ value: String, calendar: Calendar) -> Date? {
        let isUTC = value.uppercased().hasSuffix("Z")
        for format in ["yyyyMMdd'T'HHmmss'Z'", "yyyyMMdd'T'HHmmss", "yyyyMMdd"] {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.calendar = calendar
            formatter.timeZone = isUTC ? TimeZone(secondsFromGMT: 0) : calendar.timeZone
            formatter.dateFormat = format
            if let date = formatter.date(from: value) { return date }
        }
        return nil
    }

    private static func untilValue(_ date: Date, allDay: Bool, calendar: Calendar) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = calendar
        formatter.timeZone = allDay ? calendar.timeZone : TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = allDay ? "yyyyMMdd" : "yyyyMMdd'T'HHmmss'Z'"
        let value: Date
        if allDay {
            value = date
        } else {
            let localDay = calendar.startOfDay(for: date)
            let nextDay = calendar.date(byAdding: .day, value: 1, to: localDay) ?? localDay.addingTimeInterval(86400)
            value = nextDay.addingTimeInterval(-1)
        }
        return formatter.string(from: value)
    }
}
