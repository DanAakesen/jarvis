import Foundation

/// What the app and its screen-broadcast extension agree on about whose a broadcast is and when it must end. The app
/// and the extension both compile this file, so each file they share has one reading.
///
/// The extension serves two parties. The general screen share (Chat, Voice and Control Center) has always been served
/// by it and ends on a blanket stop file. A Live call writes a request before the system's sheet is shown; the extension
/// reads it when the broadcast starts. A current request makes the broadcast that request's own: only the call that made
/// it sees it and only that request can end it, and Chat and Voice neither see it nor end it. A request the call
/// cancelled before the extension started ends the broadcast the moment it starts, so a stop given during the system's
/// countdown, or while the app is suspended, is not lost. A request names one share: a later request replaces it, and a
/// broadcast of an earlier request ends rather than carry on beside the new one.
public enum ScreenShareHandoff {
    /// How long a request or a cancel is about a broadcast that starts now, and how long a running Live broadcast waits
    /// to hear from the app before it ends itself. The app renews the request several times a second while it waits for
    /// the sheet and while the broadcast runs, so an app that was killed leaves nothing recording for longer than this.
    public static let window: TimeInterval = 15

    static let maximumDataBytes = 128
    static let maximumIDLength = 64

    /// App-owned across both broadcast owners. A sheet closes after its dismissal animation, which
    /// may be later than the workspace result. An older dismissal cannot release a newer sheet.
    public struct PrivateReview: Sendable {
        private let marker: URL

        public init(container: URL) {
            marker = container.appendingPathComponent("private-review")
        }

        public var active: Bool { FileManager.default.fileExists(atPath: marker.path) }

        public func begin(id: String) throws {
            try Data(id.utf8).write(to: marker, options: .atomic)
        }

        public func end(id: String) {
            guard (try? Data(contentsOf: marker)) == Data(id.utf8) else { return }
            reset()
        }

        /// A new app process has no surviving sheet. The broadcast extension never clears this file.
        public func reset() { try? FileManager.default.removeItem(at: marker) }
    }

    /// Whose broadcast it is, and whose broadcast a reader looks for.
    public enum Owner: Equatable, Sendable {
        /// Chat, Voice and a broadcast started from Control Center.
        case general
        /// A Live call's screen share, named by the request the call made for it.
        case live(requestID: String)
    }

    private static func isPlainID(_ text: String) -> Bool {
        !text.isEmpty && text.count <= maximumIDLength && !text.contains(where: { $0.isWhitespace })
    }

    // MARK: The live marker

    /// What the extension writes while a broadcast is running: the broadcast's own token on the first line, and for a
    /// Live broadcast `live <request id>` on the second. The file's modification date is the heartbeat.
    public struct Marker: Equatable, Sendable {
        public let token: String
        public let owner: Owner

        public init(token: String, owner: Owner) {
            self.token = token
            self.owner = owner
        }

        /// Nil unless the content is exactly a token, or a token and an owner line: nothing is ever shared on a guess.
        public init?(data: Data) {
            guard data.count <= ScreenShareHandoff.maximumDataBytes,
                  let text = String(data: data, encoding: .utf8) else { return nil }
            let lines = text.trimmingCharacters(in: .whitespacesAndNewlines)
                .split(separator: "\n", omittingEmptySubsequences: false)
                .map { $0.trimmingCharacters(in: .whitespaces) }
            guard let token = lines.first, ScreenShareHandoff.isPlainID(token) else { return nil }
            switch lines.count {
            case 1:
                self.init(token: token, owner: .general)
            case 2:
                let prefix = "live "
                let id = String(lines[1].dropFirst(prefix.count))
                guard lines[1].hasPrefix(prefix), ScreenShareHandoff.isPlainID(id) else { return nil }
                self.init(token: token, owner: .live(requestID: id))
            default:
                return nil
            }
        }

        public var data: Data {
            switch owner {
            case .general: Data(token.utf8)
            case let .live(requestID): Data("\(token)\nlive \(requestID)".utf8)
            }
        }

        /// Whether a reader looking for `viewpoint` sees this broadcast as its own.
        public func isVisible(to viewpoint: Owner) -> Bool { owner == viewpoint }
    }

    // MARK: The request

    /// What a Live call wrote for the broadcast it is about to ask the system for, or has running. The file's
    /// modification date is when the app last renewed or changed it.
    public struct Request: Equatable, Sendable {
        public enum State: String, Sendable {
            case requested
            case cancelled
        }

        public let id: String
        public let state: State
        public let touchedAt: Date

        public init(id: String, state: State, touchedAt: Date) {
            self.id = id
            self.state = state
            self.touchedAt = touchedAt
        }

        public init?(data: Data, touchedAt: Date) {
            guard data.count <= ScreenShareHandoff.maximumDataBytes,
                  let text = String(data: data, encoding: .utf8) else { return nil }
            let parts = text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ", omittingEmptySubsequences: false)
            guard parts.count == 2, let state = State(rawValue: String(parts[0])),
                  ScreenShareHandoff.isPlainID(String(parts[1])) else { return nil }
            self.init(id: String(parts[1]), state: state, touchedAt: touchedAt)
        }

        public static func data(id: String, state: State) -> Data {
            Data("\(state.rawValue) \(id)".utf8)
        }

        public func isCurrent(at now: Date) -> Bool {
            now.timeIntervalSince(touchedAt) <= ScreenShareHandoff.window
        }
    }

    // MARK: What the extension decides

    public enum Start: Equatable, Sendable {
        /// A current request is waiting for this broadcast: it is that Live call's.
        case adopt(requestID: String)
        /// The Live call cancelled before the extension started: the broadcast ends at once and publishes nothing.
        case cancel(requestID: String)
        /// No current request: a general broadcast, served as before.
        case general
    }

    /// Read once, when the broadcast starts. A request that is no longer current is about no broadcast that can start now.
    public static func start(for request: Request?, now: Date) -> Start {
        guard let request, request.isCurrent(at: now) else { return .general }
        switch request.state {
        case .requested: return .adopt(requestID: request.id)
        case .cancelled: return .cancel(requestID: request.id)
        }
    }

    /// Read on every heartbeat, whether or not the screen changed. A Live broadcast ends when its request was cancelled,
    /// replaced or removed, and when the app stopped renewing it.
    public static func shouldEnd(liveRequestID: String, request: Request?, now: Date) -> Bool {
        guard let request, request.id == liveRequestID else { return true }
        switch request.state {
        case .cancelled: return true
        case .requested: return !request.isCurrent(at: now)
        }
    }

    // MARK: The files

    public static func readRequest(at url: URL, fileManager: FileManager = .default) -> Request? {
        guard let attributes = try? fileManager.attributesOfItem(atPath: url.path),
              let touchedAt = attributes[.modificationDate] as? Date,
              let data = try? Data(contentsOf: url) else { return nil }
        return Request(data: data, touchedAt: touchedAt)
    }

    public static func writeRequest(id: String, state: Request.State, at url: URL) {
        try? Request.data(id: id, state: state).write(to: url, options: .atomic)
    }

    /// Keeps the request `id` current. Only the modification date moves, and only of a request still asked for, so a
    /// renewal that lands after a cancel can never bring the request back or lengthen the cancel, and one request never
    /// keeps another alive.
    public static func renewRequest(id: String, at url: URL, now: Date = Date(), fileManager: FileManager = .default) {
        guard let request = readRequest(at: url, fileManager: fileManager),
              request.id == id, request.state == .requested else { return }
        try? fileManager.setAttributes([.modificationDate: now], ofItemAtPath: url.path)
    }

    /// Cancels the request `id` and leaves any other request alone. With another party's broadcast already running no
    /// start is waiting, so the request is dropped instead of left to end a broadcast Dan starts later. A request the
    /// extension already removed (its broadcast has ended) needs nothing.
    public static func cancelRequest(
        id: String,
        at url: URL,
        runningBroadcast: Owner?,
        fileManager: FileManager = .default
    ) {
        guard let request = readRequest(at: url, fileManager: fileManager), request.id == id else { return }
        if runningBroadcast == Owner.general {
            try? fileManager.removeItem(at: url)
        } else if request.state != .cancelled {
            writeRequest(id: id, state: .cancelled, at: url)
        }
    }

    /// Removes the request `id` once its broadcast is over, never a newer one.
    public static func removeRequest(id: String, at url: URL, fileManager: FileManager = .default) {
        guard readRequest(at: url, fileManager: fileManager)?.id == id else { return }
        try? fileManager.removeItem(at: url)
    }

    /// The marker, only while it is fresh: a broadcast that stopped renewing it is over.
    public static func readMarker(
        at url: URL,
        freshFor: TimeInterval,
        now: Date = Date(),
        fileManager: FileManager = .default
    ) -> Marker? {
        guard let attributes = try? fileManager.attributesOfItem(atPath: url.path),
              let touchedAt = attributes[.modificationDate] as? Date,
              now.timeIntervalSince(touchedAt) <= freshFor,
              let data = try? Data(contentsOf: url) else { return nil }
        return Marker(data: data)
    }
}
