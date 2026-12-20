import Foundation

public enum JarvisInsightsError: Error, Equatable, Sendable {
    case invalidResponse
    case invalidRequest
    /// HTTP 503 `linked_feedback_unavailable`: the thumb was saved on the side that was rated, but the backend could
    /// not mirror it onto the linked finding or message. Sending the identical request again repairs the mirror.
    case linkedFeedbackUnavailable
    /// HTTP 503 `feedback_write_unavailable`: the backend wrote nothing on either side. There is no partial save to repair;
    /// the owner's draft stays and the same tap can be made again.
    case feedbackNotSaved
    /// HTTP 409 `outreach_rating_changed`: the vote changed on another device since it was read, so nothing was written.
    /// `current` is the message as the server holds it now, when the answer carried one.
    case outreachRatingChanged(current: JarvisOutreachRecord?)
}

enum JarvisLinkedFeedback {
    /// A thumb request is sent with 503 allowed through (and 409 when it carries an `expectedRevision`), so the transport
    /// never replays it on its own: the caller
    /// first reads what the server holds now. Any other 503 stays the plain outage it always was.
    static func check(_ response: HTTPResponse) throws {
        struct Reply: Decodable {
            let error: String?
            let current: JarvisOutreachRecord?
            private enum CodingKeys: String, CodingKey { case error, current }
            init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                error = (try? c.decodeIfPresent(String.self, forKey: .error)) ?? nil
                current = (try? c.decodeIfPresent(JarvisOutreachRecord.self, forKey: .current)) ?? nil
            }
        }
        switch response.statusCode {
        case 503:
            switch (try? JSONDecoder().decode(Reply.self, from: response.body))?.error {
            case "linked_feedback_unavailable": throw JarvisInsightsError.linkedFeedbackUnavailable
            case "feedback_write_unavailable": throw JarvisInsightsError.feedbackNotSaved
            default: throw JarvisClientError.serviceUnavailable
            }
        case 409:
            let reply = try? JSONDecoder().decode(Reply.self, from: response.body)
            guard reply?.error == "outreach_rating_changed" else { throw JarvisClientError.httpStatus(409) }
            throw JarvisInsightsError.outreachRatingChanged(current: reply?.current)
        default:
            return
        }
    }
}

/// Why a Usage, Status or Proactive read or write failed, reduced to what the screens can say.
public enum JarvisInsightsFailure: Equatable, Sendable {
    case signInRequired
    case notConfigured
    case unavailable
    case timedOut
    case offline
    case invalidResponse
    case conflict
    case failed

    public init(_ error: Error) {
        if let error = error as? JarvisClientError {
            switch error {
            case .signInRequired, .notOwner: self = .signInRequired
            case .invalidBaseURL, .tokenStoreFailure: self = .notConfigured
            case .timedOut: self = .timedOut
            case .networkFailure, .serviceUnavailable, .rateLimited: self = .offline
            case .responseDecodingFailure, .responseEncodingFailure: self = .invalidResponse
            case .httpStatus(404): self = .unavailable
            case .httpStatus(409): self = .conflict
            default: self = .failed
            }
        } else if let error = error as? JarvisInsightsError {
            switch error {
            case .outreachRatingChanged: self = .conflict
            case .feedbackNotSaved: self = .failed
            default: self = .invalidResponse
            }
        } else {
            self = .failed
        }
    }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .signInRequired: .signInNeeded
        case .notConfigured: .notConfigured
        case .unavailable: .unavailable
        case .timedOut: .timedOut
        case .offline: .offline
        case .invalidResponse: .invalidResponse
        case .conflict, .failed: .loadFailed
        }
    }
}

/// Decodes a list one element at a time: an element that does not decode is left out, so it cannot blank the rest.
struct JarvisLossyArray<Element: Decodable>: Decodable {
    let elements: [Element]

    private struct Skipped: Decodable {}

    init(from decoder: Decoder) throws {
        var container = try decoder.unkeyedContainer()
        var elements: [Element] = []
        while !container.isAtEnd {
            if let element = try? container.decode(Element.self) {
                elements.append(element)
            } else {
                _ = try container.decode(Skipped.self)
            }
        }
        self.elements = elements
    }
}

/// Date helpers shared by the three pages. Dates are shown in Danish time, like the web app.
public enum JarvisInsightsDates {
    public static let timeZone = TimeZone(identifier: "Europe/Copenhagen") ?? TimeZone(secondsFromGMT: 0)!

    public static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        calendar.firstWeekday = 2
        calendar.minimumDaysInFirstWeek = 4
        return calendar
    }()

    // Formatters are made once and reused. Usage, Proactive and Notes parse and format dates for every row on
    // every redraw; making new formatters each time blocked the main thread for many seconds (#2435).
    // Foundation's date formatters are thread safe once set up, so sharing them is safe.
    nonisolated(unsafe) private static let fractionalParser: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    nonisolated(unsafe) private static let plainParser: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static let formatters = JarvisDateFormatterCache.shared

    public static func parse(_ value: String) -> Date? {
        fractionalParser.date(from: value) ?? plainParser.date(from: value)
    }

    /// `yyyy-MM-dd` for the Danish calendar day containing the date.
    public static func dayKey(_ date: Date) -> String {
        dayKey(date, in: calendar)
    }

    /// `yyyy-MM-dd` for the day containing the date in the given calendar, for lists that follow the phone's own day.
    public static func dayKey(_ date: Date, in calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    public static func date(fromDayKey key: String) -> Date? {
        let parts = key.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12))
    }

    /// A moment as the owner's device reads it: the time alone on the calendar's current day, otherwise date and time.
    /// Pass the device calendar for an event that already happened; Copenhagen is for values the server schedules there.
    public static func moment(
        _ date: Date,
        language: JarvisAppLanguage,
        calendar: Calendar,
        now: Date = Date()
    ) -> String {
        let sameDay = calendar.isDate(date, inSameDayAs: now)
        return format(date, language: language, dateStyle: sameDay ? .none : .short, timeStyle: .short, in: calendar)
    }

    public static func format(
        _ date: Date,
        language: JarvisAppLanguage,
        dateStyle: DateFormatter.Style = .none,
        timeStyle: DateFormatter.Style = .short,
        in calendar: Calendar
    ) -> String {
        let key = "\(language.locale.identifier)|local|\(dateStyle.rawValue)|\(timeStyle.rawValue)|\(calendar.identifier)|\(calendar.timeZone.identifier)"
        return formatters.formatter(for: key) { formatter in
            formatter.locale = language.locale
            formatter.calendar = calendar
            formatter.timeZone = calendar.timeZone
            formatter.dateStyle = dateStyle
            formatter.timeStyle = timeStyle
        }.string(from: date)
    }

    public static func format(
        _ date: Date,
        language: JarvisAppLanguage,
        dateStyle: DateFormatter.Style = .none,
        timeStyle: DateFormatter.Style = .short
    ) -> String {
        let key = "\(language.locale.identifier)|style|\(dateStyle.rawValue)|\(timeStyle.rawValue)"
        return formatters.formatter(for: key) { formatter in
            formatter.locale = language.locale
            formatter.calendar = calendar
            formatter.timeZone = timeZone
            formatter.dateStyle = dateStyle
            formatter.timeStyle = timeStyle
        }.string(from: date)
    }

    public static func template(_ date: Date, _ template: String, language: JarvisAppLanguage) -> String {
        Self.template(date, template, language: language, in: calendar)
    }

    public static func template(
        _ date: Date, _ template: String, language: JarvisAppLanguage, in calendar: Calendar
    ) -> String {
        let key = "\(language.locale.identifier)|template|\(template)|\(calendar.timeZone.identifier)"
        return formatters.formatter(for: key) { formatter in
            formatter.locale = language.locale
            formatter.calendar = calendar
            formatter.timeZone = calendar.timeZone
            formatter.setLocalizedDateFormatFromTemplate(template)
        }.string(from: date)
    }

    /// "just now", "5 min ago", "3 h ago", "2 d ago".
    public static func elapsed(from date: Date, now: Date, language: JarvisAppLanguage) -> String {
        let minutes = max(0, Int(now.timeIntervalSince(date) / 60))
        if minutes < 1 { return JarvisInsightsLocalization.string(.justNow, language: language) }
        if minutes < 60 { return JarvisInsightsLocalization.format(.minutesAgo, language: language, minutes) }
        if minutes < 1_440 { return JarvisInsightsLocalization.format(.hoursAgo, language: language, minutes / 60) }
        return JarvisInsightsLocalization.format(.daysAgo, language: language, minutes / 1_440)
    }
}

/// Date formatters made once per key and kept. A configured `DateFormatter` is thread safe for formatting.
final class JarvisDateFormatterCache: @unchecked Sendable {
    static let shared = JarvisDateFormatterCache()

    private let lock = NSLock()
    private var formatters: [String: DateFormatter] = [:]

    func formatter(for key: String, configure: (DateFormatter) -> Void) -> DateFormatter {
        lock.lock()
        defer { lock.unlock() }
        if let formatter = formatters[key] { return formatter }
        let formatter = DateFormatter()
        configure(formatter)
        formatters[key] = formatter
        return formatter
    }
}
