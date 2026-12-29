import Foundation

// Only the live editor holds this closure. The token stays out of error text and stored drafts.
struct CalendarRecoveryOffer: Error, Sendable {
    let keepOriginal: @Sendable () async throws -> Void
}

public enum JarvisCalendarSourceError: Error, Equatable, Sendable {
    case conflict
    case failed
    /// The calendar is read only (the backend answered 403).
    case readOnly
    /// The event was deleted elsewhere.
    case notFound
    /// The backend refused the change and said why (a series with guests, or a later moved occurrence).
    case refused(String)
    /// Only part of a repeating change was saved; the server's sentence says how to finish it.
    case partlyChanged(String)
    /// The event is not where the owner saw it, so a move that was worked out from that place is not sent.
    case changed
    /// The signed-in account may no longer read the calendar (401 or 403), so nothing read before is shown.
    case accessLost
}

/// What a move changed, so it can be undone to the exact times it started from.
public struct JarvisCalendarMoveRecord: Equatable, Sendable {
    public let id: String
    public let calendarId: String?
    public let title: String
    public let allDay: Bool
    public let originalStart: Date
    public let originalEnd: Date
    public let movedStart: Date
    public let movedEnd: Date
}

/// How a save treats the event's link to a Jarvis note.
public enum JarvisCalendarNoteLink: Equatable, Sendable {
    case unchanged
    case set(String)
    case remove
}

/// Reads and edits Dan's calendars through the backend (`/calendar/calendars`, `/calendar/events`). Without a
/// calendar id everything works on the main calendar.
public struct JarvisBackendCalendarSource: JarvisTodayCalendarSource {
    /// The most calendars one read may name.
    public static let maximumCalendarIds = 20
    private static let seriesHeaders = ["X-Jarvis-iCloud-Series": "1"]
    private let client: JarvisClient

    public init(client: JarvisClient) {
        self.client = client
    }

    public func entries(from: Date, to: Date) async throws -> [JarvisTodayCalendarEntry] {
        try await page(from: from, to: to).entries
    }

    public func page(from: Date, to: Date) async throws -> (entries: [JarvisTodayCalendarEntry], truncated: Bool) {
        let result = try await fetch(from: from, to: to)
        return (result.entries, result.truncated)
    }

    /// The calendars Dan can see and which of them are shown. `needs_consent` is a normal answer, not a failure.
    public func calendars() async throws -> JarvisCalendarList {
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .get, path: ["calendar", "calendars"], idempotent: true
            )
        } catch let error as JarvisClientError {
            throw Self.readFailure(error)
        }
        guard response.statusCode == 200, response.body.count <= 256 * 1024,
              let payload = try? JSONDecoder().decode(CalendarsPayload.self, from: response.body),
              payload.calendars.count <= 500 else {
            throw JarvisTodayDataError.failed
        }
        return JarvisCalendarList(needsConsent: payload.status == "needs_consent", calendars: payload.calendars)
    }

    /// Events in a window. `query` searches titles and places (the backend allows up to 366 days with it);
    /// `calendarIds` limits the read to those calendars (at most 20). A calendar that fails is listed, not fatal.
    public func fetch(from: Date, to: Date, query: String? = nil,
                      calendarIds: [String] = []) async throws -> JarvisCalendarEventsPage {
        let formatter = ISO8601DateFormatter()
        var items = [
            URLQueryItem(name: "from", value: formatter.string(from: from)),
            URLQueryItem(name: "to", value: formatter.string(from: to)),
        ]
        if let query = query?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty {
            items.append(URLQueryItem(name: "q", value: query))
        }
        if !calendarIds.isEmpty {
            items.append(URLQueryItem(name: "calendarIds",
                                      value: calendarIds.prefix(Self.maximumCalendarIds).joined(separator: ",")))
        }
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .get, path: ["calendar", "events"], queryItems: items, headers: Self.seriesHeaders, idempotent: true
            )
        } catch let error as JarvisClientError {
            throw Self.readFailure(error)
        }
        guard response.statusCode == 200,
              response.body.count <= 1024 * 1024,
              let payload = try? JSONDecoder().decode(Payload.self, from: response.body),
              payload.events.count <= 200 else {
            throw JarvisTodayDataError.failed
        }
        return JarvisCalendarEventsPage(
            entries: payload.events.compactMap { $0.entry(timeZone: payload.timeZone) },
            truncated: payload.truncated == true,
            failedCalendarIds: payload.failedCalendarIds ?? []
        )
    }

    public func event(id: String, calendarId: String? = nil) async throws -> JarvisTodayCalendarEntry {
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .get, path: ["calendar", "events", id],
                queryItems: Self.calendarQuery(calendarId), headers: Self.seriesHeaders, idempotent: true,
                additionalSuccessStatuses: [404]
            )
        } catch let error as JarvisClientError {
            if case .rateLimited = error { throw error }
            if error == .networkFailure || error == .timedOut { throw JarvisTodayDataError.offline }
            throw JarvisTodayDataError.failed
        }
        // A 404 means the event is gone, which an unsent edit must not mistake for a failed read.
        if response.statusCode == 404 { throw JarvisCalendarSourceError.notFound }
        guard response.statusCode == 200,
              response.body.count <= 256 * 1024,
              let payload = try? JSONDecoder().decode(EventResponse.self, from: response.body),
              let entry = payload.event.entry(timeZone: payload.timeZone), entry.id == id else {
            throw JarvisTodayDataError.failed
        }
        return entry
    }

    private static func readFailure(_ error: JarvisClientError) -> any Error {
        switch error {
        case .networkFailure, .timedOut: JarvisTodayDataError.offline
        case .notOwner, .signInRequired: JarvisCalendarSourceError.accessLost
        default: JarvisTodayDataError.failed
        }
    }

    fileprivate static func calendarQuery(_ calendarId: String?) -> [URLQueryItem] {
        guard let calendarId, !calendarId.isEmpty else { return [] }
        return [URLQueryItem(name: "calendarId", value: calendarId)]
    }

    private struct CalendarsPayload: Decodable {
        let status: String
        let calendars: [JarvisCalendarInfo]
    }

    private struct Payload: Decodable {
        let truncated: Bool?
        let timeZone: String?
        let events: [Event]
        let failedCalendarIds: [String]?
    }

    private struct EventResponse: Decodable {
        let event: Event
        let timeZone: String?
    }

    private struct Event: Decodable {
        let etag: String?
        let id: String
        let subject: String
        let start: String
        let end: String
        let allDay: Bool?
        let location: String?
        let description: String?
        let recurrence: [String]?
        let recurringEventId: String?
        let calendarId: String?
        let readOnly: Bool?
        let transparency: String?
        let reminders: JarvisCalendarReminders?
        let noteId: String?
        let workMirror: Bool?
        let canDelete: Bool?

        func entry(timeZone: String?) -> JarvisTodayCalendarEntry? {
            let range: (Date, Date)?
            if allDay == true {
                var calendar = Calendar(identifier: .gregorian)
                calendar.timeZone = timeZone.flatMap(TimeZone.init(identifier:)) ?? .current
                range = Self.day(start, calendar).flatMap { first in
                    Self.day(end, calendar).map { (first, $0) }
                }
            } else {
                range = Self.instant(start).flatMap { first in
                    Self.instant(end).map { (first, $0) }
                }
            }
            guard let range, !id.isEmpty, subject.count <= 500 else { return nil }
            return JarvisTodayCalendarEntry(
                id: id, title: subject, start: range.0, end: range.1,
                location: location?.isEmpty == false ? location : nil,
                description: description,
                recurrence: recurrence,
                recurringEventId: recurringEventId,
                timeZone: timeZone,
                allDay: allDay,
                etag: etag,
                calendarId: calendarId,
                readOnly: readOnly,
                transparency: transparency,
                reminders: reminders,
                noteId: noteId,
                workMirror: workMirror,
                canDelete: canDelete
            )
        }

        /// The backend writes `toISOString()` (with milliseconds); plain seconds are accepted too.
        private static func instant(_ value: String) -> Date? {
            let fractional = ISO8601DateFormatter()
            fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value)
        }

        private static func day(_ value: String, _ calendar: Calendar) -> Date? {
            let parts = value.split(separator: "-").compactMap { Int($0) }
            guard parts.count == 3 else { return nil }
            return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
        }
    }
}

extension JarvisBackendCalendarSource {
    /// Creates (no `version`) or changes an event. The event's `calendarId` goes in the body on every call.
    /// `following` changes "this and later" of a series and returns the new series id.
    @discardableResult
    public func save(id: String, title: String, start: Date, end: Date, allDay: Bool,
                     calendar: Calendar, version: String?, location: String?, description: String?,
                     recurrence: [String]?, calendarId: String? = nil, reminders: JarvisCalendarReminders? = nil,
                     transparency: String? = nil, noteLink: JarvisCalendarNoteLink = .unchanged,
                     workMirror: Bool? = nil, following: Bool = false) async throws -> String? {
        struct Fields: Encodable {
            let id: String?
            let subject, start, end: String
            let allDay: Bool
            let location: String?
            let description: String?
            let recurrence: [String]?
            let calendarId: String?
            let reminders: JarvisCalendarReminders?
            let transparency: String?
            let noteLink: JarvisCalendarNoteLink
            let workMirror: Bool?
            let scope: String?

            enum CodingKeys: String, CodingKey {
                case id, subject, start, end, allDay, location, description, recurrence
                case calendarId, reminders, transparency, noteId, workMirror, scope
            }

            enum ReminderKeys: String, CodingKey { case useDefault, minutes }

            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encodeIfPresent(id, forKey: .id)
                try container.encode(subject, forKey: .subject)
                try container.encode(start, forKey: .start)
                try container.encode(end, forKey: .end)
                try container.encode(allDay, forKey: .allDay)
                try container.encodeIfPresent(location, forKey: .location)
                try container.encodeIfPresent(description, forKey: .description)
                try container.encodeIfPresent(recurrence, forKey: .recurrence)
                try container.encodeIfPresent(calendarId, forKey: .calendarId)
                try container.encodeIfPresent(transparency, forKey: .transparency)
                try container.encodeIfPresent(workMirror, forKey: .workMirror)
                try container.encodeIfPresent(scope, forKey: .scope)
                if let reminders {
                    var nested = container.nestedContainer(keyedBy: ReminderKeys.self, forKey: .reminders)
                    if reminders.useDefault {
                        try nested.encode(true, forKey: .useDefault)
                    } else {
                        try nested.encode(reminders.normalised.minutes, forKey: .minutes)
                    }
                }
                switch noteLink {
                case .unchanged: break
                case .set(let value): try container.encode(value, forKey: .noteId)
                case .remove: try container.encodeNil(forKey: .noteId)
                }
            }
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        let fields = Fields(id: version == nil ? id : nil, subject: title,
                            start: allDay ? formatter.string(from: start) : start.ISO8601Format(),
                            end: allDay ? formatter.string(from: end) : end.ISO8601Format(), allDay: allDay,
                            location: location, description: description, recurrence: recurrence,
                            calendarId: calendarId?.isEmpty == false ? calendarId : nil,
                            reminders: reminders, transparency: transparency, noteLink: noteLink,
                            workMirror: workMirror, scope: following && version != nil ? "following" : nil)
        var headers = version.map { ["If-Match": $0] } ?? [:]
        if calendarId?.hasPrefix("icloud:") == true { headers.merge(Self.seriesHeaders) { _, value in value } }
        let response: HTTPResponse
        do {
            let prefix = "icloud_" + String((calendarId ?? "").dropFirst(7)) + "_"
            if calendarId?.hasPrefix("icloud:") == true, following, version != nil,
               id.hasPrefix(prefix), !id.dropFirst(prefix.count).hasPrefix("_") {
                let (reply, followUp) = try await client.conditionalPatch(
                    path: ["calendar", "events", id], headers: headers, body: try JSONEncoder().encode(fields),
                    additionalSuccessStatuses: [400, 404, 409, 412, 503])
                response = reply
                struct Offer: Decodable { let code, keepOriginalToken: String }
                if reply.statusCode == 503, let offer = try? JSONDecoder().decode(Offer.self, from: reply.body),
                   offer.code == "series_partly_changed", offer.keepOriginalToken.utf8.count == 32,
                   offer.keepOriginalToken.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil {
                    throw CalendarRecoveryOffer {
                        let result = try await followUp("keep-original", ["X-Jarvis-Recovery": offer.keepOriginalToken])
                        struct Resolution: Decodable { let resolution: String }
                        guard result.statusCode == 200,
                              try JSONDecoder().decode(Resolution.self, from: result.body).resolution == "original_kept"
                        else { throw JarvisCalendarSourceError.failed }
                    }
                }
            } else {
                response = try await client.performAuthenticatedRequest(
                    method: version == nil ? .post : .patch,
                    path: version == nil ? ["calendar", "events"] : ["calendar", "events", id],
                    headers: headers, body: try JSONEncoder().encode(fields), idempotent: false,
                    additionalSuccessStatuses: version == nil ? [400, 404, 409] : [400, 404, 409, 412, 503]
                )
            }
        } catch JarvisClientError.notOwner {
            throw JarvisCalendarSourceError.readOnly
        }
        try Self.check(response)
        guard following, response.statusCode == 200 else { return nil }
        struct Created: Decodable { let id: String }
        return (try? JSONDecoder().decode(Created.self, from: response.body))?.id
    }

    /// Moves one event by days and minutes on the calendar's clock face. The move is relative, so it first reads the
    /// occurrence the owner saw and refuses (`changed`) unless it still starts and ends where they saw it: a move
    /// whose answer was lost, or one made elsewhere, is never applied twice. With `seriesId` the series' own times are
    /// shifted. Only the new times are sent; place, notes, reminders and busy/free stay as the calendar holds them.
    public func move(id: String, seriesId: String? = nil, calendarId: String?, expectedStart: Date,
                     expectedEnd: Date, by delta: DateComponents, calendar: Calendar) async throws
        -> JarvisCalendarMoveRecord {
        let seen = try await event(id: id, calendarId: calendarId)
        guard Self.same(seen.start, expectedStart), Self.same(seen.end, expectedEnd) else {
            throw JarvisCalendarSourceError.changed
        }
        var target = seen
        if let seriesId { target = try await event(id: seriesId, calendarId: calendarId) }
        guard let version = target.etag, !version.isEmpty else { throw JarvisCalendarSourceError.failed }
        let movedStart = JarvisCalendarWallClock.shifted(target.start, by: delta, calendar: calendar)
        let movedEnd = JarvisCalendarWallClock.shifted(target.end, by: delta, calendar: calendar)
        try await save(
            id: target.id, title: target.title, start: movedStart, end: movedEnd, allDay: target.allDay == true,
            calendar: calendar, version: version, location: nil, description: nil, recurrence: nil,
            calendarId: target.calendarId ?? calendarId
        )
        return JarvisCalendarMoveRecord(
            id: target.id, calendarId: target.calendarId ?? calendarId, title: target.title,
            allDay: target.allDay == true, originalStart: target.start, originalEnd: target.end,
            movedStart: movedStart, movedEnd: movedEnd
        )
    }

    /// Puts a moved event back to the exact times it had, as long as it still sits where the move left it.
    public func undo(_ record: JarvisCalendarMoveRecord, calendar: Calendar) async throws {
        let latest = try await event(id: record.id, calendarId: record.calendarId)
        guard Self.same(latest.start, record.movedStart), Self.same(latest.end, record.movedEnd) else {
            throw JarvisCalendarSourceError.changed
        }
        guard let version = latest.etag, !version.isEmpty else { throw JarvisCalendarSourceError.failed }
        try await save(
            id: latest.id, title: latest.title, start: record.originalStart, end: record.originalEnd,
            allDay: record.allDay, calendar: calendar, version: version, location: nil, description: nil,
            recurrence: nil, calendarId: latest.calendarId ?? record.calendarId
        )
    }

    private static func same(_ first: Date, _ second: Date) -> Bool {
        abs(first.timeIntervalSince(second)) < 1
    }

    /// Deletes an event, or with `following` this occurrence and every later one.
    public func delete(id: String, version: String, calendarId: String? = nil, following: Bool = false) async throws {
        var items = Self.calendarQuery(calendarId)
        if following { items.append(URLQueryItem(name: "scope", value: "following")) }
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .delete, path: ["calendar", "events", id], queryItems: items,
                headers: ["If-Match": version], idempotent: false, additionalSuccessStatuses: [400, 404, 409, 412]
            )
        } catch JarvisClientError.notOwner {
            throw JarvisCalendarSourceError.readOnly
        }
        try Self.check(response)
    }

    private static func check(_ response: HTTPResponse) throws {
        switch response.statusCode {
        case 200..<300: return
        case 409, 412: throw JarvisCalendarSourceError.conflict
        case 404: throw JarvisCalendarSourceError.notFound
        case 400:
            struct Reason: Decodable { let error: String }
            if let reason = try? JSONDecoder().decode(Reason.self, from: response.body).error
                .trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
                throw JarvisCalendarSourceError.refused(String(reason.prefix(300)))
            }
            throw JarvisCalendarSourceError.failed
        case 503:
            struct Partial: Decodable { let error: String; let code: String }
            if let partial = try? JSONDecoder().decode(Partial.self, from: response.body),
               partial.code == "series_partly_changed" {
                throw JarvisCalendarSourceError.partlyChanged(String(partial.error.prefix(300)))
            }
            throw JarvisClientError.serviceUnavailable
        default: throw JarvisCalendarSourceError.failed
        }
    }
}

