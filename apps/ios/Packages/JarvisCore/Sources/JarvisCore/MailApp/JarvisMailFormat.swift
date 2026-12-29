import Foundation

/// Words Mail shows: folder names, times, empty states and the address fields.
public enum JarvisMailFormat {
    public static let folders: [JarvisMailFolder] = [.inbox, .starred, .sent, .drafts, .archive, .spam, .trash]
    public static let suggestions: [JarvisMailFolder] = [.needsReply, .waiting]

    public static func title(_ place: JarvisMailPlace, labels: [JarvisMailLabel]) -> String {
        switch place {
        case .label(let id): labels.first { $0.id == id }?.name ?? "Label"
        case .folder(let folder): title(folder)
        }
    }

    public static func title(_ folder: JarvisMailFolder) -> String {
        switch folder {
        case .inbox: "Inbox"
        case .starred: "Starred"
        case .sent: "Sent"
        case .drafts: "Drafts"
        case .archive: "Archive"
        case .spam: "Spam"
        case .trash: "Trash"
        case .needsReply: "Needs reply"
        case .waiting: "Waiting for others"
        }
    }

    private static func formatter(_ format: String, calendar: Calendar) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = format
        return formatter
    }

    public static func clock(_ date: Date, calendar: Calendar = .current) -> String {
        formatter("HH:mm", calendar: calendar).string(from: date)
    }

    /// The row's time: a clock today, a weekday within the week, then the date.
    public static func listTime(_ date: Date?, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let date else { return "" }
        if calendar.isDate(date, inSameDayAs: now) { return clock(date, calendar: calendar) }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date),
                                           to: calendar.startOfDay(for: now)).day ?? 0
        if days > 0 && days < 7 { return formatter("EEE", calendar: calendar).string(from: date) }
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        return formatter(sameYear ? "d MMM" : "d MMM yyyy", calendar: calendar).string(from: date)
    }

    /// The open message's time.
    public static func messageTime(_ date: Date?, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let date else { return "" }
        if calendar.isDate(date, inSameDayAs: now) { return "Today " + clock(date, calendar: calendar) }
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        return formatter(sameYear ? "d MMM HH:mm" : "d MMM yyyy HH:mm", calendar: calendar).string(from: date)
    }

    public static func emptyText(place: JarvisMailPlace, filter: JarvisMailStore.Filter, isSearch: Bool,
                                 labels: [JarvisMailLabel]) -> String {
        if isSearch { return "No mail matches that search." }
        if filter == .unread { return "Nothing unread in \(title(place, labels: labels))." }
        if filter == .needsReply || place == .folder(.needsReply) { return "Nothing looks like it needs a reply." }
        return "\(title(place, labels: labels)) is empty."
    }

    public static func hint(place: JarvisMailPlace, filter: JarvisMailStore.Filter) -> String? {
        if filter == .needsReply || place == .folder(.needsReply) {
            return "A suggestion: only mail that asks you to do something."
        }
        if place == .folder(.waiting) { return "Mail you sent that looks like it still waits for an answer. A guess." }
        return nil
    }

    /// The words Windows' Summarize sends; the turn carries the shown message's selection.
    public static func summarizeRequest(isPartial: Bool) -> String {
        isPartial ? "Summarize this message. Only part of it could be read, so say the summary is incomplete."
            : "Summarize this message."
    }

    /// A message's text for when its own layout cannot be shown. An email's plain part is often left with its code,
    /// so an HTML email that reads like code is read from the service's inert rebuild instead.
    public static func readableText(_ message: JarvisMailMessage) -> String {
        guard let html = message.html, looksLikeCode(message.text) else { return message.text }
        let lines = html
            .replacingOccurrences(of: #"<br\s*/?>|</(li|tr|div)>"#, with: "\n",
                                  options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: #"</(p|h[1-6]|blockquote|table)>"#, with: "\n\n",
                                  options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: "<[^>]*>", with: "", options: .regularExpression)
        return JarvisMailText.decodeEntities(lines)
            .replacingOccurrences(of: #"[ \t\x{A0}]*\n[ \t\x{A0}]*"#, with: "\n", options: .regularExpression)
            .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func looksLikeCode(_ text: String) -> Bool {
        text.range(of: #"<(!doctype|/?(html|head|body|table|tbody|tr|td|div|span|p|br|style|a|img|font|center)\b)|@media\b|[#.][\w-]+\s*\{|\{[^{}]{0,300}:[^{}]{0,300};"#,
                   options: [.regularExpression, .caseInsensitive]) != nil
    }

    public static func rowLabel(_ row: JarvisMailRow, time: String) -> String {
        var parts = [row.sender, row.subject.isEmpty ? "No subject" : row.subject, time]
        if row.isUnread { parts.insert("Unread", at: 0) }
        if row.isDraft { parts.insert("Draft", at: 0) }
        if row.isStarred { parts.append("Starred") }
        if row.hasAttachments { parts.append("Has attachments") }
        if row.count > 1 { parts.append("\(row.count) messages") }
        return parts.joined(separator: ". ")
    }

    // MARK: Addresses

    public static func addressText(_ addresses: [JarvisMailAddress]) -> String {
        addresses.map { address in
            guard let name = address.name, !name.isEmpty, name != address.email else { return address.email }
            let quoted = name.contains(where: { ",;<>\"".contains($0) })
                ? "\"" + name.replacingOccurrences(of: "\"", with: "'") + "\"" : name
            return "\(quoted) <\(address.email)>"
        }.joined(separator: ", ")
    }

    /// The addresses typed in a field; `nil` when any entry is not an address.
    public static func addresses(_ text: String) -> [JarvisMailAddress]? {
        var entries: [String] = []
        var current = ""
        var isQuoted = false
        for character in text {
            if character == "\"" { isQuoted.toggle() }
            if (character == "," || character == ";" || character.isNewline) && !isQuoted {
                entries.append(current)
                current = ""
            } else {
                current.append(character)
            }
        }
        entries.append(current)
        var result: [JarvisMailAddress] = []
        for raw in entries {
            let entry = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if entry.isEmpty { continue }
            var email = entry
            var name: String?
            if entry.hasSuffix(">"), let open = entry.lastIndex(of: "<") {
                email = String(entry[entry.index(after: open)..<entry.index(before: entry.endIndex)])
                    .trimmingCharacters(in: .whitespaces)
                let label = entry[..<open].trimmingCharacters(in: CharacterSet(charactersIn: " \""))
                name = label.isEmpty ? nil : label
            }
            guard isAddress(email) else { return nil }
            result.append(JarvisMailAddress(email: email, name: name))
        }
        return result
    }

    static func isAddress(_ value: String) -> Bool {
        value.range(of: #"^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$"#, options: .regularExpression) != nil
    }
}

/// A `mailto:` link tapped inside Jarvis. The app opens its own compose sheet; iOS is not asked to.
public struct JarvisMailLink: Equatable, Sendable {
    public var to: [String]
    public var cc: [String]
    public var subject: String
    public var body: String

    public init(to: [String] = [], cc: [String] = [], subject: String = "", body: String = "") {
        self.to = to
        self.cc = cc
        self.subject = subject
        self.body = body
    }

    public init?(_ url: URL) {
        guard url.scheme?.lowercased() == "mailto",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        self.init()
        let split = { (value: String) -> [String] in
            value.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        }
        to = split(components.path)
        for item in components.queryItems ?? [] {
            guard let value = item.value, value.count <= 20_000 else { continue }
            switch item.name.lowercased() {
            case "to": to += split(value)
            case "cc": cc += split(value)
            // Hidden recipients from a link are never taken over silently.
            case "subject": subject = String(value.filter { !$0.isNewline }.prefix(998))
            case "body": body = value.replacingOccurrences(of: "\r\n", with: "\n")
            default: break
            }
        }
        to = Array(to.filter(JarvisMailFormat.isAddress).prefix(50))
        cc = Array(cc.filter(JarvisMailFormat.isAddress).prefix(50))
    }
}
