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
public struct JarvisCalendarEventsPage: Codable, Equatable, Sendable {
    public let entries: [JarvisTodayCalendarEntry]
    public let truncated: Bool
    public let failedCalendarIds: [String]

    public init(entries: [JarvisTodayCalendarEntry], truncated: Bool, failedCalendarIds: [String] = []) {
        self.entries = entries
        self.truncated = truncated
        self.failedCalendarIds = failedCalendarIds
    }
}

/// One bounded, display-only copy of the last calendar window. A fresh calendar list determines which
/// calendars may be shown. An entry from a different window or selection must never fill a failed read.
public struct JarvisCalendarWindow: Codable, Equatable, Sendable {
    private let range: DateInterval
    private let calendars: [String]
    public let page: JarvisCalendarEventsPage
    public let readAt: Date

    public init(range: DateInterval, calendars: [String], page: JarvisCalendarEventsPage, readAt: Date) {
        self.range = range
        self.calendars = calendars
        self.page = page
        self.readAt = readAt
    }

    public func matches(range: DateInterval, calendars: [String]) -> Bool {
        self.range == range && self.calendars == calendars
    }

    /// Nothing in its days was cut off or failed to load.
    var isComplete: Bool { !page.truncated && page.failedCalendarIds.isEmpty }

    /// The events of the days inside this window, read at the same moment.
    func clipped(to inner: DateInterval) -> JarvisCalendarWindow {
        let entries = page.entries.filter {
            $0.start < inner.end && ($0.end > inner.start || $0.start >= inner.start)
        }
        return JarvisCalendarWindow(
            range: inner, calendars: calendars,
            page: .init(entries: entries, truncated: false), readAt: readAt)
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

/// Pure eligibility, tap-cooldown and snap logic for dragging a timed event on the iPhone 5-day grid.
public enum JarvisCalendarEventMove {
    /// Whether a timed event block may arm its hold-then-drag move recogniser right now. Read-only events, open
    /// editors, blank-slot holds and a second finger on another event while one is moving all stay disabled.
    public static func canRecognizeMove(
        eventID: String,
        isReadOnly: Bool,
        activeDragID: String?,
        isHoldingBlankSlot: Bool,
        isEditorOpen: Bool
    ) -> Bool {
        guard !isReadOnly, !isHoldingBlankSlot, !isEditorOpen else { return false }
        return activeDragID == nil || activeDragID == eventID
    }

    /// Whether a tap on a timed event block should open its editor right now. Blocks taps during an active move or
    /// blank-slot hold and during the brief cooldown right after a hold ends, so lifting a held event in place never
    /// also opens its editor.
    public static func canOpenOnTap(
        activeDragID: String?,
        isHoldingBlankSlot: Bool,
        now: Date,
        lastMoveEndedAt: Date,
        cooldown: TimeInterval
    ) -> Bool {
        guard activeDragID == nil, !isHoldingBlankSlot else { return false }
        return now.timeIntervalSince(lastMoveEndedAt) > cooldown
    }

    /// Snaps a vertical drag distance in points to the nearest `snapMinutes` increment.
    public static func snappedMinutes(
        translationHeight: Double,
        hourHeight: Double,
        snapMinutes: Int = 15
    ) -> Int {
        guard hourHeight > 0, snapMinutes > 0 else { return 0 }
        let stepsPerHour = 60.0 / Double(snapMinutes)
        return Int((translationHeight / hourHeight * stepsPerHour).rounded()) * snapMinutes
    }

    /// Converts a window-space drag translation into the snapped new start date, or `nil` when the event is read-only,
    /// the grid geometry is invalid, or the snapped target equals the event's original start.
    public static func targetStart(
        from start: Date,
        translationWidth: Double,
        translationHeight: Double,
        columnWidth: Double,
        hourHeight: Double,
        snapMinutes: Int = 15,
        isReadOnly: Bool,
        calendar: Calendar
    ) -> Date? {
        guard !isReadOnly, columnWidth > 0, hourHeight > 0, snapMinutes > 0 else { return nil }
        let dayShift = Int((translationWidth / columnWidth).rounded())
        let minutes = snappedMinutes(
            translationHeight: translationHeight,
            hourHeight: hourHeight,
            snapMinutes: snapMinutes
        )
        guard dayShift != 0 || minutes != 0 else { return nil }
        let shiftedDay = calendar.date(byAdding: .day, value: dayShift, to: start) ?? start
        guard let target = calendar.date(byAdding: .minute, value: minutes, to: shiftedDay),
              target != start else {
            return nil
        }
        return target
    }
}

/// Pure, token-guarded state machine for hold-to-move and blank-slot hold interactions on the iPhone 5-day grid.
/// Cancelling an interaction (date/window change, refresh removing the dragged block, block disappearance, editor open,
/// or scene backgrounding) releases scroll/paging immediately and invalidates the active token so late UIKit callbacks
/// can neither commit a stale move nor reset a newer interaction.
public struct JarvisCalendarEventMoveSession: Equatable, Sendable {
    public private(set) var activeEventID: String?
    public private(set) var activeToken: UInt64?
    public private(set) var translationWidth: Double = 0
    public private(set) var translationHeight: Double = 0
    public private(set) var isHoldingBlankSlot = false
    public private(set) var blankHoldToken: UInt64?
    public private(set) var lastMoveEndedAt: Date = .distantPast
    /// Monotonically incremented only when an active interaction is cancelled, telling still-mounted UIKit recognisers
    /// to abort their in-flight touch sequence immediately.
    public private(set) var resetGeneration: UInt64 = 0
    private var nextToken: UInt64 = 0

    public init() {}

    public var isHandlingInteraction: Bool {
        activeEventID != nil || isHoldingBlankSlot
    }

    public func canRecognizeMove(eventID: String, isReadOnly: Bool, isEditorOpen: Bool) -> Bool {
        JarvisCalendarEventMove.canRecognizeMove(
            eventID: eventID,
            isReadOnly: isReadOnly,
            activeDragID: activeEventID,
            isHoldingBlankSlot: isHoldingBlankSlot,
            isEditorOpen: isEditorOpen
        )
    }

    public func canOpenOnTap(now: Date, cooldown: TimeInterval) -> Bool {
        JarvisCalendarEventMove.canOpenOnTap(
            activeDragID: activeEventID,
            isHoldingBlankSlot: isHoldingBlankSlot,
            now: now,
            lastMoveEndedAt: lastMoveEndedAt,
            cooldown: cooldown
        )
    }

    public mutating func beginMove(eventID: String, isReadOnly: Bool, isEditorOpen: Bool) -> UInt64? {
        guard activeEventID == nil,
              canRecognizeMove(eventID: eventID, isReadOnly: isReadOnly, isEditorOpen: isEditorOpen) else {
            return nil
        }
        nextToken &+= 1
        activeEventID = eventID
        activeToken = nextToken
        return nextToken
    }

    @discardableResult
    public mutating func updateMove(
        token: UInt64,
        eventID: String,
        translationWidth: Double,
        translationHeight: Double
    ) -> Bool {
        guard activeToken == token, activeEventID == eventID else { return false }
        self.translationWidth = translationWidth
        self.translationHeight = translationHeight
        return true
    }

    public mutating func endMove(
        token: UInt64,
        eventID: String,
        translationWidth: Double?,
        translationHeight: Double?,
        start: Date,
        columnWidth: Double,
        hourHeight: Double,
        snapMinutes: Int = 15,
        isReadOnly: Bool,
        calendar: Calendar,
        now: Date
    ) -> Date? {
        guard activeToken == token, activeEventID == eventID else { return nil }
        activeEventID = nil
        activeToken = nil
        self.translationWidth = 0
        self.translationHeight = 0
        lastMoveEndedAt = now
        guard let translationWidth, let translationHeight else { return nil }
        return JarvisCalendarEventMove.targetStart(
            from: start,
            translationWidth: translationWidth,
            translationHeight: translationHeight,
            columnWidth: columnWidth,
            hourHeight: hourHeight,
            snapMinutes: snapMinutes,
            isReadOnly: isReadOnly,
            calendar: calendar
        )
    }

    public mutating func beginBlankHold(isEditorOpen: Bool) -> UInt64? {
        guard activeEventID == nil, !isHoldingBlankSlot, !isEditorOpen else { return nil }
        nextToken &+= 1
        isHoldingBlankSlot = true
        blankHoldToken = nextToken
        return nextToken
    }

    public func isActiveBlankHold(token: UInt64) -> Bool {
        isHoldingBlankSlot && blankHoldToken == token
    }

    @discardableResult
    public mutating func endBlankHold(token: UInt64) -> Bool {
        guard isHoldingBlankSlot, blankHoldToken == token else { return false }
        isHoldingBlankSlot = false
        blankHoldToken = nil
        return true
    }

    /// Cancels any active move or blank-slot hold (for example on `selectedDay`/`firstDay` change, editor open,
    /// backgrounding, or view disappearance), releasing scroll/paging locks without imposing a tap cooldown.
    @discardableResult
    public mutating func cancelInteraction() -> Bool {
        guard isHandlingInteraction else { return false }
        activeEventID = nil
        activeToken = nil
        translationWidth = 0
        translationHeight = 0
        isHoldingBlankSlot = false
        blankHoldToken = nil
        resetGeneration &+= 1
        return true
    }

    /// Cancels an active move when a data refresh removes the dragged event from the visible movable timed slots
    /// (deleted, moved outside the visible days, converted to all-day, or changed to read-only).
    @discardableResult
    public mutating func reconcileVisibleTimedEvents(_ movableVisibleEventIDs: Set<String>) -> Bool {
        guard let activeEventID, !movableVisibleEventIDs.contains(activeEventID) else { return false }
        self.activeEventID = nil
        activeToken = nil
        translationWidth = 0
        translationHeight = 0
        resetGeneration &+= 1
        return true
    }

    /// Cancels an active move if its own event block leaves the view hierarchy without UIKit delivering `.cancelled`.
    @discardableResult
    public mutating func handleBlockDisappear(eventID: String) -> Bool {
        guard activeEventID == eventID else { return false }
        activeEventID = nil
        activeToken = nil
        translationWidth = 0
        translationHeight = 0
        resetGeneration &+= 1
        return true
    }
}
