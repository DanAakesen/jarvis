import Foundation
import JarvisCore

/// Synthetic runtime playback used only by the existing explicit screenshot-fixture client.
actor JarvisRuntimeTestFixtureTransport: HTTPTransport {
    private let base: any HTTPTransport
    private var created = false
    private var sent = false
#if DEBUG && targetEnvironment(simulator)
    private var calendarDetails: [String: [String: Any]] = [:]
#endif

    init(base: any HTTPTransport) { self.base = base }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let path = request.url.path
#if DEBUG && targetEnvironment(simulator)
        if let response = try JarvisCalendarFixtureData.response(for: request) { return response }
#endif
#if targetEnvironment(simulator)
        if request.method == .get, path == "/api/calendar/events",
           ProcessInfo.processInfo.arguments.contains("--screenshot-screen=calendar") {
            let calendar = JarvisHealthSyncWindow.calendar
            let query = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let formatter = ISO8601DateFormatter()
            guard let startValue = query.first(where: { $0.name == "from" })?.value,
                  let endValue = query.first(where: { $0.name == "to" })?.value,
                  let from = formatter.date(from: startValue), let to = formatter.date(from: endValue) else {
                throw FixtureTransportError.requestMismatch
            }
            let appointments = [(0, 10, "Design review"), (0, 14, "Gym session"), (1, 12, "Lunch"), (3, 9, "Planning")]
            var events: [[String: Any]] = []
            for (index, item) in appointments.enumerated() {
                let (offset, hour, title) = item
                guard let day = calendar.date(byAdding: .day, value: offset, to: from),
                      let start = calendar.date(bySettingHour: hour, minute: 0, second: 0, of: day), start < to else { continue }
                var appointment: [String: Any] = ["id": "fixture-\(index)", "subject": title, "etag": "\"1\"", "allDay": false,
                    "start": formatter.string(from: start), "end": formatter.string(from: start.addingTimeInterval(3600))]
#if DEBUG
                if index == 0, ProcessInfo.processInfo.arguments.contains("--screenshot-calendar-event-editor"),
                   let seriesStart = calendar.date(byAdding: .weekOfYear, value: -1, to: start) {
                    appointment["location"] = "Studio 3"
                    appointment["description"] = "Bring the latest sketches for review."
                    var series = appointment
                    series["id"] = "fixture-series"
                    series["etag"] = "\"2\""
                    series["start"] = formatter.string(from: seriesStart)
                    series["end"] = formatter.string(from: seriesStart.addingTimeInterval(3600))
                    series["recurrence"] = ["RRULE:FREQ=WEEKLY"]
                    appointment["recurringEventId"] = "fixture-series"
                    calendarDetails["fixture-0"] = appointment
                    calendarDetails["fixture-series"] = series
                }
#endif
                events.append(appointment)
            }
            return try json(200, ["events": events, "timeZone": calendar.timeZone.identifier, "truncated": false])
        }
#if DEBUG
        if request.method == .get, path.hasPrefix("/api/calendar/events/"),
           ProcessInfo.processInfo.arguments.contains("--screenshot-calendar-event-editor"),
           let id = request.url.pathComponents.last, let event = calendarDetails[id] {
            return try json(200, ["event": event, "timeZone": JarvisHealthSyncWindow.calendar.timeZone.identifier])
        }
#endif
#endif
        if request.method == .get && path == "/api/conversation/runtime-tests" {
            return try json(200, ["current": ["available": true],
                                  "copilot": ["available": false, "reason": "copilot_not_configured"]])
        }
        if request.method == .post && path == "/api/conversation/sessions",
           let body = request.body,
           let value = try JSONSerialization.jsonObject(with: body) as? [String: String],
           let runtime = value["runtimeTest"] {
            guard runtime == "current", !created else { throw FixtureTransportError.requestMismatch }
            created = true
            return try json(201, ["id": "99", "channel": "chat", "language": value["language"] ?? "en", "runtimeTest": runtime])
        }
        if request.method == .get && path == "/api/conversation/history",
           URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems?.contains(
               where: { $0.name == "sessionId" && $0.value == "99" }
           ) == true {
            guard created else { throw FixtureTransportError.requestMismatch }
            return try json(200, ["messages": sent ? [historyMessage("990", role: "dan", text: "Synthetic test message"),
                                                      historyMessage("991", role: "jarvis", text: "Synthetic isolated runtime reply")] : [],
                                  "nextCursor": NSNull()])
        }
        return try await base.send(request)
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        guard request.method == .post && request.url.path == "/api/conversation/sessions/99/turns" else {
            return try await base.stream(request)
        }
        guard created, !sent else { throw FixtureTransportError.requestMismatch }
        sent = true
        let text = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: String]
        let user = try event("user", message("990", role: "dan", text: text?["text"] ?? "Synthetic test message"))
        let done = try event("done", message("991", role: "jarvis", text: "Synthetic isolated runtime reply"))
        let acknowledgment = try event("acknowledgment", ["text": "I’ll inspect the fixture and verify the result."])
        let tool = ["type": "tool-call-started", "source": "chat", "activityId": "00000000-0000-4000-8000-000000000001", "messageId": "990", "toolName": "vault_search"]
        let started = try event("tool_activity", tool)
        let finished = try event("tool_activity", tool.merging(["type": "tool-call-finished", "outcome": "ok"]) { _, new in new })
        var groupedEvents = ""
        for index in 2...11 {
            let call = ["type": "tool-call-started", "source": "chat",
                        "activityId": String(format: "00000000-0000-4000-8000-%012d", index),
                        "messageId": "990", "toolName": "repo_list"]
            groupedEvents += try event("tool_activity", call)
            let completed = try event("tool_activity", call.merging([
                "type": "tool-call-finished", "outcome": index == 3 ? "refused" : "ok",
            ]) { _, new in new })
            groupedEvents += completed + completed // Replay must not inflate the count.
        }
        let capturedGroups = groupedEvents
        let phase = try event("progress", ["phase": "tools"])
        return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: AsyncThrowingStream { continuation in
            let task = Task {
                continuation.yield(Data((user + acknowledgment + started + phase).utf8))
                do { try await Task.sleep(for: .seconds(6)) }
                catch { continuation.finish(throwing: error); return }
                continuation.yield(Data((finished + capturedGroups + done).utf8))
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        })
    }

    private func message(_ id: String, role: String, text: String) -> [String: Any] {
        ["id": id, "sessionId": "99", "role": role, "text": text, "at": "2026-11-06T07:00:00Z"]
    }

    private func historyMessage(_ id: String, role: String, text: String) -> [String: Any] {
        message(id, role: role, text: text).merging([
            "channel": "chat", "language": "en", "interrupted": false, "toolCalls": [], "attachments": [],
        ]) { _, value in value }
    }

    private func json(_ status: Int, _ body: [String: Any]) throws -> HTTPResponse {
        HTTPResponse(statusCode: status, headers: ["content-type": "application/json"], body: try JSONSerialization.data(withJSONObject: body))
    }

    private func event(_ name: String, _ body: [String: Any]) throws -> String {
        "event: \(name)\ndata: \(String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self))\n\n"
    }
}
