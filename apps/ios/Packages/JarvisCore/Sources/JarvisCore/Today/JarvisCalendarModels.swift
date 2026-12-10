import Foundation

/// An event's reminders as the backend returns and accepts them: Google's defaults, or up to five minute offsets.
public struct JarvisCalendarReminders: Codable, Equatable, Sendable {
    public static let maximumCount = 5
    public static let maximumMinutes = 40_320

    public var useDefault: Bool
    public var minutes: [Int]

    public init(useDefault: Bool = true, minutes: [Int] = []) {
        self.useDefault = useDefault
        self.minutes = minutes
    }

    private enum CodingKeys: String, CodingKey { case useDefault, minutes }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        useDefault = try container.decodeIfPresent(Bool.self, forKey: .useDefault) ?? true
        minutes = try container.decodeIfPresent([Int].self, forKey: .minutes) ?? []
    }

    /// The reminders cleaned for the wire: at most five distinct offsets inside Google's range, largest first.
    public var normalised: JarvisCalendarReminders {
        let valid = Set(minutes.filter { (0...Self.maximumMinutes).contains($0) }).sorted(by: >)
        return JarvisCalendarReminders(useDefault: useDefault, minutes: Array(valid.prefix(Self.maximumCount)))
    }
}

/// How Dan may use one calendar. Only `writer` and `owner` can be changed.
public enum JarvisCalendarAccessRole: String, Codable, Sendable {
    case freeBusyReader, reader, writer, owner

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        self = JarvisCalendarAccessRole(rawValue: value) ?? .freeBusyReader
    }

    public var canWrite: Bool { self == .writer || self == .owner }
}

/// One calendar from `GET /calendar/calendars`.
public struct JarvisCalendarInfo: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let colour: String?
    public let accessRole: JarvisCalendarAccessRole
    public let primary: Bool
    public let selected: Bool

    public init(id: String, name: String, colour: String? = nil, accessRole: JarvisCalendarAccessRole = .owner,
                primary: Bool = false, selected: Bool = true) {
        self.id = id
        self.name = name
        self.colour = colour
        self.accessRole = accessRole
        self.primary = primary
        self.selected = selected
    }

    public var isReadOnly: Bool { !accessRole.canWrite }
    /// A calendar someone else owns and Dan can write to.
    public var isShared: Bool { !primary && accessRole == .writer }
}

/// The calendars Dan can see. `needsConsent` means only the main calendar is connected.
public struct JarvisCalendarList: Equatable, Sendable {
    public let needsConsent: Bool
    public let calendars: [JarvisCalendarInfo]

    public init(needsConsent: Bool, calendars: [JarvisCalendarInfo]) {
        self.needsConsent = needsConsent
        self.calendars = calendars
    }

    /// The calendar new events go to unless Dan picks another: the main one, else the first he can write to.
    public var defaultWritable: JarvisCalendarInfo? {
        calendars.first { $0.primary && !$0.isReadOnly } ?? calendars.first { !$0.isReadOnly }
    }
}

/// One window of events, with the calendars that failed to load.
public struct JarvisCalendarEventsPage: Equatable, Sendable {
    public let entries: [JarvisTodayCalendarEntry]
    public let truncated: Bool
    public let failedCalendarIds: [String]

    public init(entries: [JarvisTodayCalendarEntry], truncated: Bool, failedCalendarIds: [String] = []) {
        self.entries = entries
        self.truncated = truncated
        self.failedCalendarIds = failedCalendarIds
    }
}

/// Maps a calendar's account colour onto the design's data colours. The design allows four hues plus a neutral, so
/// purple and cyan (and anything else) land on the nearest allowed one.
public enum JarvisCalendarColour {
    /// Data slots in the design's order: orange, blue, red, green. `neutral` is the grey for calendars with no colour.
    public static let neutral = 4
    private static let hues: [(slot: Int, hue: Double)] = [(0, 35), (1, 212), (2, 3), (3, 135)]
    private static let minimumSaturation = 0.12

    /// The design slot for a `#rrggbb` colour. Without a usable colour the calendar's position picks one.
    public static func slot(forHex hex: String?, fallbackIndex: Int = 0) -> Int {
        guard let hsb = hsb(hex) else { return abs(fallbackIndex) % hues.count }
        guard hsb.saturation >= minimumSaturation, hsb.brightness > 0.08 else { return neutral }
        return hues.min { distance($0.hue, hsb.hue) < distance($1.hue, hsb.hue) }?.slot ?? neutral
    }

    private static func distance(_ a: Double, _ b: Double) -> Double {
        let gap = abs(a - b).truncatingRemainder(dividingBy: 360)
        return min(gap, 360 - gap)
    }

    private static func hsb(_ hex: String?) -> (hue: Double, saturation: Double, brightness: Double)? {
        guard var text = hex?.trimmingCharacters(in: .whitespaces), !text.isEmpty else { return nil }
        if text.hasPrefix("#") { text.removeFirst() }
        if text.count == 3 { text = text.map { "\($0)\($0)" }.joined() }
        guard text.count == 6, let value = Int(text, radix: 16) else { return nil }
        let red = Double((value >> 16) & 0xFF) / 255
        let green = Double((value >> 8) & 0xFF) / 255
        let blue = Double(value & 0xFF) / 255
        let high = max(red, green, blue), low = min(red, green, blue), span = high - low
        guard high > 0 else { return (0, 0, 0) }
        var hue = 0.0
        if span > 0 {
            if high == red { hue = (green - blue) / span }
            else if high == green { hue = 2 + (blue - red) / span }
            else { hue = 4 + (red - green) / span }
            hue = (hue * 60).truncatingRemainder(dividingBy: 360)
            if hue < 0 { hue += 360 }
        }
        return (hue, span / high, high)
    }
}

extension JarvisCalendarRecurrenceDraft {
    /// The next dates the repeat produces after the event's own start, for the "Next: 14 Dec, 21 Dec" line.
    public func nextDates(after anchor: Date, count wanted: Int, calendar: Calendar) -> [Date] {
        guard wanted > 0, choice != .never, choice != .other else { return [] }
        let step = max(1, interval)
        let firstDay = calendar.startOfDay(for: anchor)
        let time = calendar.dateComponents([.hour, .minute], from: anchor)
        let lastDay = end == .onDate ? until.map { calendar.startOfDay(for: $0) } : nil
        let anchorWeekStart = calendar.dateInterval(of: .weekOfYear, for: firstDay)?.start ?? firstDay
        let anchorParts = calendar.dateComponents([.day, .month], from: firstDay)
        let weekdaySet = Set(weekdays.isEmpty ? [calendar.component(.weekday, from: firstDay)] : weekdays)

        var found: [Date] = []
        var occurrences = 0
        for offset in 0..<(366 * 5) {
            let day: Date?
            switch choice {
            case .daily: day = calendar.date(byAdding: .day, value: offset * step, to: firstDay)
            case .weekly:
                guard let candidate = calendar.date(byAdding: .day, value: offset, to: firstDay) else { day = nil; break }
                let weekStart = calendar.dateInterval(of: .weekOfYear, for: candidate)?.start ?? candidate
                let weeks = calendar.dateComponents([.weekOfYear], from: anchorWeekStart, to: weekStart).weekOfYear ?? 0
                day = weekdaySet.contains(calendar.component(.weekday, from: candidate)) && weeks % step == 0 ? candidate : nil
            case .monthly:
                let candidate = calendar.date(byAdding: .month, value: offset * step, to: firstDay)
                day = candidate.flatMap { calendar.component(.day, from: $0) == anchorParts.day ? $0 : nil }
            case .yearly:
                let candidate = calendar.date(byAdding: .year, value: offset * step, to: firstDay)
                day = candidate.flatMap {
                    let parts = calendar.dateComponents([.day, .month], from: $0)
                    return parts.day == anchorParts.day && parts.month == anchorParts.month ? $0 : nil
                }
            case .never, .other: day = nil
            }
            guard let day else { continue }
            if let lastDay, day > lastDay { break }
            occurrences += 1
            if end == .afterCount, occurrences > count { break }
            if day > firstDay, let dated = calendar.date(byAdding: time, to: day) {
                found.append(dated)
                if found.count == wanted { break }
            }
        }
        return found
    }
}
