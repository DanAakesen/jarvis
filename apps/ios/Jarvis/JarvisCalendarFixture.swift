#if DEBUG && targetEnvironment(simulator)
import Foundation
import JarvisCore

/// Made-up calendars and events for the Calendar screenshots (`--screenshot-calendar-fixture`). Every window is
/// filled from the weekday, so any week or month shows the same neutral pattern. Writes answer with success.
enum JarvisCalendarFixtureData {
    static var isActive: Bool {
        ProcessInfo.processInfo.arguments.contains("--screenshot-calendar-fixture")
    }

    private static let calendar = JarvisHealthSyncWindow.calendar
    private static let personal = "fixture-personal"
    private static let work = "fixture-work"
    private static let family = "fixture-family"
    private static let team = "fixture-team"
    private static let seriesId = "fixture-series-gym"

    static func response(for request: HTTPRequest) throws -> HTTPResponse? {
        guard isActive else { return nil }
        let path = request.url.path
        guard path.hasPrefix("/api/calendar/") else { return nil }
        switch (request.method, path) {
        case (.get, "/api/calendar/calendars"):
            return try json(200, ["status": "ok", "calendars": calendars])
        case (.get, "/api/calendar/events"):
            return try events(request)
        case (.get, _) where path.hasPrefix("/api/calendar/events/"):
            guard let id = request.url.pathComponents.last, let event = detail(id) else { return try json(404, [:]) }
            return try json(200, ["event": event, "timeZone": calendar.timeZone.identifier])
        case (.post, "/api/calendar/events"):
            return HTTPResponse(statusCode: 201, headers: ["content-type": "application/json"], body: Data("{}".utf8))
        case (.patch, _), (.delete, _):
            return HTTPResponse(statusCode: 204)
        default:
            return nil
        }
    }

    private static var calendars: [[String: Any]] {
        [
            ["id": personal, "name": "Personal", "colour": "#e8710a", "accessRole": "owner", "primary": true, "selected": true],
            ["id": work, "name": "Work", "colour": "#1a73e8", "accessRole": "owner", "primary": false, "selected": true],
            ["id": family, "name": "Family", "colour": "#0b8043", "accessRole": "writer", "primary": false, "selected": true],
            ["id": team, "name": "Team calendar", "colour": "#8e24aa", "accessRole": "reader", "primary": false, "selected": true],
        ]
    }

    private static func events(_ request: HTTPRequest) throws -> HTTPResponse {
        let query = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let formatter = ISO8601DateFormatter()
        guard let fromText = query.first(where: { $0.name == "from" })?.value,
              let toText = query.first(where: { $0.name == "to" })?.value,
              let from = formatter.date(from: fromText), let to = formatter.date(from: toText) else {
            return try json(400, ["error": "Invalid window"])
        }
        let search = query.first(where: { $0.name == "q" })?.value?.lowercased()
        var list: [[String: Any]] = []
        var day = calendar.startOfDay(for: from)
        while day < to, list.count < 200 {
            for item in dayEvents(day) {
                if let search, !((item["subject"] as? String)?.lowercased().contains(search) ?? false) { continue }
                list.append(item)
            }
            day = calendar.date(byAdding: .day, value: 1, to: day) ?? to
        }
        return try json(200, ["events": list, "timeZone": calendar.timeZone.identifier, "truncated": false])
    }

    private static func stamp(_ day: Date, _ hour: Double) -> String {
        let minutes = Int((hour * 60).rounded())
        let date = calendar.date(byAdding: .minute, value: minutes, to: day) ?? day
        return ISO8601DateFormatter().string(from: date)
    }

    private static func dateText(_ day: Date) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: day)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    private static func key(_ day: Date) -> String {
        dateText(day).replacingOccurrences(of: "-", with: "")
    }

    private static func timed(_ day: Date, _ index: Int, _ title: String, _ from: Double, _ to: Double, _ calendarId: String,
                              location: String? = nil, readOnly: Bool = false, repeating: Bool = false) -> [String: Any] {
        var event: [String: Any] = [
            "id": "fx-\(key(day))-\(index)", "subject": title, "etag": "\"1\"", "allDay": false,
            "start": stamp(day, from), "end": stamp(day, to), "calendarId": calendarId, "readOnly": readOnly,
            "transparency": "busy",
        ]
        if let location { event["location"] = location }
        if repeating { event["recurringEventId"] = seriesId }
        return event
    }

    private static func dayEvents(_ day: Date) -> [[String: Any]] {
        let weekday = calendar.component(.weekday, from: day)
        let today = calendar.isDateInToday(day)
        var list: [[String: Any]] = []
        if (2...6).contains(weekday) { list.append(timed(day, 0, "Stand-up", 9.5, 10, work)) }
        if weekday == 3 || weekday == 5 { list.append(timed(day, 1, "Design review", 14, 15.5, work, location: "Room 4")) }
        if weekday == 4 {
            list.append(timed(day, 2, "Lunch with a friend", 12, 13, personal))
            list.append(timed(day, 3, "Company update", 16, 17, team, readOnly: true))
        }
        if weekday == 6 { list.append(timed(day, 4, "Gym session", 17, 18, personal, repeating: true)) }
        if weekday == 7 {
            list.append(timed(day, 5, "Market", 10, 12, family))
            list.append(timed(day, 6, "Swim class", 11, 12.5, family))
        }
        if weekday == 1 {
            let next = calendar.date(byAdding: .day, value: 1, to: day) ?? day
            list.append([
                "id": "fx-\(key(day))-7", "subject": "Family day", "etag": "\"1\"", "allDay": true,
                "start": dateText(day), "end": dateText(next), "calendarId": family, "readOnly": false,
                "transparency": "free",
            ])
        }
        if today { list.append(timed(day, 8, "Check-up", 11, 12, personal, location: "Clinic")) }
        return list
    }

    private static func detail(_ id: String) -> [String: Any]? {
        if id == seriesId {
            let start = calendar.date(byAdding: .weekOfYear, value: -6, to: calendar.startOfDay(for: Date())) ?? Date()
            var event = timed(start, 4, "Gym session", 17, 18, personal)
            event["id"] = seriesId
            event["etag"] = "\"2\""
            event["recurrence"] = ["RRULE:FREQ=WEEKLY"]
            event["reminders"] = ["useDefault": false, "minutes": [30]]
            return event
        }
        let parts = id.split(separator: "-")
        guard parts.count == 3, parts[0] == "fx", let index = Int(parts[2]) else { return nil }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "yyyyMMdd"
        guard let day = formatter.date(from: String(parts[1])),
              var event = dayEvents(day).first(where: { ($0["id"] as? String) == id }), index >= 0 else { return nil }
        event["reminders"] = ["useDefault": false, "minutes": [10]]
        if event["subject"] as? String == "Design review" { event["description"] = "Walk through the latest sketches." }
        return event
    }

    private static func json(_ status: Int, _ body: [String: Any]) throws -> HTTPResponse {
        HTTPResponse(
            statusCode: status, headers: ["content-type": "application/json"],
            body: try JSONSerialization.data(withJSONObject: body)
        )
    }
}

/// DEBUG-only launch arguments for the Calendar screenshots. Applied once: the mode before the first load, the rest
/// (an open event, a new event, search, a state) after it.
extension JarvisCalendarModel {
    func applyLaunchMode(_ arguments: [String]) {
        if let value = Self.value("--screenshot-calendar-mode=", in: arguments), let mode = JarvisCalendarMode(rawValue: value) {
            self.mode = mode
        } else if arguments.contains("--screenshot-calendar-days") {
            mode = .days
        }
    }

    func applyLaunchActions(_ arguments: [String]) async {
        guard !launchApplied, !Task.isCancelled, state == .loaded else { return }
        launchApplied = true
        if arguments.contains("--screenshot-calendar-sheet=calendars")
            || arguments.contains("--screenshot-calendar-sheet=accounts") {
            isCalendarsPresented = true
        }
        if let text = Self.value("--screenshot-calendar-search=", in: arguments) {
            beginSearch()
            searchText = text
        }
        if arguments.contains("--screenshot-calendar-new") {
            await createEditor(on: selectedDay, minutes: 10 * 60, endMinutes: 11 * 60)
        }
        if let id = Self.value("--screenshot-calendar-open=", in: arguments) ?? (
            arguments.contains("--screenshot-calendar-event-editor") ? "fixture-0" : nil
        ) {
            let match = events.first { $0.id == id } ?? events.first { $0.title == id }
                ?? events.first { $0.title == "Design review" } ?? events.first
            if let match {
                await openEditor(match)
                if arguments.contains("--screenshot-calendar-series-editor") {
                    for _ in 0..<30 where editor?.phase != .ready {
                        try? await Task.sleep(for: .milliseconds(100))
                    }
                    await editor?.choose(.all)
                }
            }
        }
        switch Self.value("--screenshot-calendar-state=", in: arguments) {
        case "offline": state = .offline
        case "failed": state = .failed
        case "empty": events = []
        default: break
        }
    }

    private static func value(_ prefix: String, in arguments: [String]) -> String? {
        arguments.first { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }
    }
}
#endif
