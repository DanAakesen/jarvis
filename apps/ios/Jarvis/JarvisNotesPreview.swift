import CryptoKit
import Foundation
import JarvisCore
import SwiftUI

#Preview("Noter · Dansk") {
    @Previewable @State var selectedTab: JarvisNotesTab = .notes
    NavigationStack {
        JarvisNotesArea(
            client: JarvisNotesPreview.makeClient(),
            language: .en,
            onRetryConfiguration: {},
            selectedTab: $selectedTab
        )
    }
    .environmentObject(JarvisNavigationModel())
    .environment(\.locale, JarvisAppLanguage.en.locale)
}

#Preview("Notes · English") {
    @Previewable @State var selectedTab: JarvisNotesTab = .notes
    NavigationStack {
        JarvisNotesArea(
            client: JarvisNotesPreview.makeClient(),
            language: .en,
            onRetryConfiguration: {},
            selectedTab: $selectedTab
        )
    }
    .environmentObject(JarvisNavigationModel())
    .environment(\.locale, JarvisAppLanguage.en.locale)
}

enum JarvisNotesPreview {
    static func makeClient() -> JarvisNotesClient? {
        guard let client = try? JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://preview.invalid/api")!, retryPolicy: RetryPolicy(maximumRetries: 0)),
            transport: JarvisNotesPreviewTransport(boardTasks: ProcessInfo.processInfo.arguments.contains("--ui-test-task-list-board")),
            tokenStore: JarvisNotesPreviewTokenStore(),
            accessTokenProvider: JarvisNotesPreviewTokenProvider()
        ) else { return nil }
        return JarvisNotesClient(client: client)
    }
}

/// Synthetic state for previews and UI tests. Requests may arrive in any navigation order.
private actor JarvisNotesPreviewTransport: HTTPTransport {
    private struct Note {
        let path: String
        var content: String
        var sha = String(repeating: "a", count: 40)
        var updatedAt = "2026-11-05T09:00:00Z"
        var title: String { JarvisNoteTitle.title(content: content, path: path) }
        var directory: String { path.split(separator: "/").dropLast().joined(separator: "/") }
        var folder: String { directory.split(separator: "/").first.map(String.init) ?? "" }
    }
    private var notes: [Note] = [
        Note(path: "welcome.md", content: "Synthetic root note with no title heading."),
        Note(path: "Work/Projects/release.md", content: "# Release plan\n\nSynthetic project note. See [[weekend]].\n"),
        Note(path: "Personal/weekend.md", content: "---\ntags: [synthetic]\n---\n# Weekend\n\nKeep decisions and next steps together.\n\n## Plan\n\n- [ ] Check the list\n- [ ] Plan the day\n\nSee also [[release]].\n"),
    ]
    private var inventory = ["Work", "Work/Projects", "Personal", "Attachments/Scans"]
    private var preferences = JarvisNotesPreferences()
    private var preferenceSequences: [UUID: Int] = [:]
    private var folderOrder: [String: [String]] = [:]
    private let timestamp = "2026-11-05T09:00:00Z"
    private var readCounts: [String: Int] = [:]
    private var conflictApplied = false
    private var tasks: [[String: Any]] = [[
        "id": String(repeating: "1", count: 64), "text": "Review release — synthetic", "done": false,
        "dueDate": "2026-11-05", "dueTime": NSNull(), "dueAt": NSNull(), "priority": "medium",
        "path": "Work/Projects/release.md", "line": 3, "heading": NSNull(), "version": String(repeating: "a", count: 64),
    ]]

    init(boardTasks: Bool = false) {
#if targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--screenshot-notes-state=pinned") {
            var visit = NotePreferenceChange(.visit, path: "welcome.md")
            visit.openedAt = timestamp
            preferences.apply(visit)
        }
        if ProcessInfo.processInfo.arguments.contains("--screenshot-notes-fixture") {
            // Made-up notes in several folders with ages from minutes to months, for the Notes screen captures.
            func stamp(hoursAgo: Double) -> String {
                ISO8601DateFormatter().string(from: Date().addingTimeInterval(-hoursAgo * 3600))
            }
            let agenda = "# Planning agenda\n\nFor Monday 13:00. Linked from [[Q1 goals]] and [[Budget 2027]].\n\n## Goals\n\n- Agree the three goals for the quarter\n- Decide the budget ceiling\n\n## Before the meeting\n\n- [x] Read last quarter's review\n- [ ] Review factory PR #412\n- [ ] Send the agenda to [[Team notes]]\n\n## Open questions\n\n- Who owns the release in January?\n- Is the hiring plan part of this meeting?\n\n%%Check the numbers before Monday%%\n\n## Notes from last time\n\nThe budget was left open. Two of the three goals carried over.\n\n![[Q1 goals]]\n"
            let handbookSections = (1...12).map { section in
                """
                ## Section \(section): Synthetic rollout check

                Keep each deployment checkpoint short, reproducible, and easy to scan over a full screen of dark text.

                - [x] Confirm synthetic fixture step \(section).1
                - [ ] Review follow-up note item \(section).2
                """
            }.joined(separator: "\n\n")
            let longHandbook = "# Synthetic long handbook\n\n" + handbookSections + "\n\nFinal synthetic handbook line for bottom clearance.\n"
            let fixture: [(String, String, Double)] = [
                ("Work/Planning agenda.md", agenda, 0.3),
                ("Work/Projects/long-handbook.md", longHandbook, 0.5),
                ("Work/Q1 goals.md", "# Q1 goals\n\nThree goals for the quarter.\n", 1.5),
                ("Work/Budget 2027.md", "# Budget 2027\n\nCeiling still open.\n", 30),
                ("Work/Team notes.md", "# Team notes\n\nWho owns what.\n", 52),
                ("Health/Training log.md", "# Training log\n\nEasy run, 5 km.\n", 4),
                ("Health/Sleep notes.md", "# Sleep notes\n\nBed before 23:00.\n", 120),
                ("Home/Shopping list.md", "# Shopping list\n\n- Oats\n- Coffee\n", 26),
                ("Home/Garden plan.md", "# Garden plan\n\nSpring beds.\n", 400),
                ("Journal/Weekend.md", "# Weekend\n\nLong walk and pancakes.\n", 20),
                ("Journal/Book ideas.md", "# Book ideas\n\nA short list.\n", 900),
            ]
            notes += fixture.map { path, content, hours in
                var note = Note(path: path, content: content)
                note.updatedAt = stamp(hoursAgo: hours)
                return note
            }
            inventory += ["Health", "Home", "Journal"]
            if ProcessInfo.processInfo.arguments.contains("--screenshot-notes-pinned") {
                var handbookPin = NotePreferenceChange(.pinNote, path: "Work/Projects/long-handbook.md")
                handbookPin.openedAt = timestamp
                preferences.apply(handbookPin)
                var pin = NotePreferenceChange(.pinNote, path: "Work/Planning agenda.md")
                pin.openedAt = timestamp
                preferences.apply(pin)
                preferences.apply(NotePreferenceChange(.pinNote, path: "Work/Q1 goals.md"))
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--ui-test-large-notes") {
            // Synthetic inventory: exercise a real, growing library without owner data or network writes.
            notes += (0..<1_000).map { index in
                let name = String(format: "note-%04d", index)
                return Note(path: "Personal/\(name).md",
                            content: "# Synthetic library note \(index)\n\nNavigation regression fixture.")
            }
        }
#endif
        guard boardTasks else { return }
        // Synthetic long titles and mixed metadata exercise the owner's task-list finding.
        let samples: [(String, String?, String?, String, String, String?)] = [
            ("Investigate the sample service catalog and prepare a recommendation for the project review", "2026-10-27", nil, "medium", "Personal", nil),
            ("**4. Review the sample agreement** · synthetic deadline", "2026-11-04", "10:00", "high", "Work", "Project kickoff"),
            ("Review roadmap draft", "2026-11-05", "14:30", "medium", "Work", "Roadmap draft"),
            ("Call the sample supplier", "2026-11-05", "16:00", "normal", "Work", "Supplier"),
            ("Water the plants", "2026-11-05", nil, "normal", "Personal", "Garden plan"),
            ("Draft budget sketch", "2026-11-06", "09:00", "normal", "Work", "Budget sketch"),
            ("Plan trip outline", "2026-11-09", nil, "normal", "Personal", "Trip outline"),
            ("Sort reference links", nil, nil, "normal", "Personal", nil),
            ("Finish the synthetic checklist", nil, nil, "high", "Work", nil),
        ]
        tasks = samples.enumerated().map { index, sample in
            let noteName = index == 2 ? "Roadmap draft" : [0, 8].contains(index) ? "Tasks" : "Synthetic"
            let heading: String? = [0, 2, 8].contains(index) ? "Tasks" : sample.5
            return ["id": String(repeating: "0", count: 63) + String(index + 1, radix: 16),
             "text": sample.0, "done": false,
             "dueDate": sample.1 as Any? ?? NSNull(), "dueTime": sample.2 as Any? ?? NSNull(),
             "dueAt": NSNull(), "priority": sample.3,
             "path": "\(sample.4)/\(noteName).md",
             "line": index + 1,
             "heading": heading as Any? ?? NSNull(),
             "version": String(repeating: "a", count: 64)]
        }
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let response = try await respond(request)
#if targetEnvironment(simulator)
        // `--ui-test-device-data`: an ETag on every read and 304 when the app already holds that body, as the server
        // answers a signed-in owner whose device has the list cached (#2435).
        if ProcessInfo.processInfo.arguments.contains("--ui-test-device-data"), request.method == .get,
           response.statusCode == 200 {
            let etag = "\"" + SHA256.hash(data: response.body).prefix(12).map { String(format: "%02x", $0) }.joined() + "\""
            if request.headers.first(where: { $0.key.caseInsensitiveCompare("If-None-Match") == .orderedSame })?.value == etag {
                return HTTPResponse(statusCode: 304, headers: ["ETag": etag])
            }
            var headers = response.headers
            headers["ETag"] = etag
            return HTTPResponse(statusCode: 200, headers: headers, body: response.body)
        }
#endif
        return response
    }

    private func respond(_ request: HTTPRequest) async throws -> HTTPResponse {
#if targetEnvironment(simulator)
        if request.method == .get {
            let path = request.url.path
            readCounts[path, default: 0] += 1
            let count = readCounts[path, default: 0]
            if ProcessInfo.processInfo.arguments.contains("--ui-test-notes-slow-graph"),
               path == "/api/knowledge/graph", count == 1 {
                try await Task.sleep(for: .seconds(5))
            }
            if ProcessInfo.processInfo.arguments.contains("--ui-test-notes-refresh-failure"),
               count == 2, ["/api/knowledge/graph", "/api/notes/tree", "/api/notes", "/api/vault/tasks"].contains(path) {
                return try json(["error": "Synthetic refresh failure"], status: 503)
            }
        }
#endif
        let query = Dictionary((URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { _, last in last })
        let body = request.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        switch (request.method, request.url.path) {
        case (.get, "/api/notes/preferences"):
            return HTTPResponse(statusCode: 200, body: try JSONEncoder().encode(preferences))
        case (.patch, "/api/notes/preferences"):
            struct Changes: Decodable { let clientId: UUID; let sequence: Int; let operations: [NotePreferenceChange] }
            let change = try JSONDecoder().decode(Changes.self, from: request.body ?? Data())
            if change.sequence > preferenceSequences[change.clientId, default: 0] {
                for operation in change.operations { preferences.apply(operation) }
                preferenceSequences[change.clientId] = change.sequence
            }
            var receipt = preferences
            receipt.appliedSequence = change.sequence
            return HTTPResponse(statusCode: 200, body: try JSONEncoder().encode(receipt))
        case (.get, "/api/notes/tree"):
            return try json(["directories": inventory, "rootNoteCount": notes.filter { $0.directory.isEmpty }.count,
                             "truncated": false, "updatedAt": timestamp])
        case (.get, "/api/notes/folder-order"):
            return try json(["orders": folderOrder.map { ["parent": $0.key, "folders": $0.value] }])
        case (.put, "/api/notes/folder-order"):
            guard let parent = body["parent"] as? String, let folders = body["folders"] as? [String],
                  JarvisFolderOrder.isValid(folders, in: parent) else {
                return try json(["error": "Synthetic folder order refused"], status: 400)
            }
            folderOrder[parent] = folders.isEmpty ? nil : folders
            return try json(["parent": parent, "folders": folders])
        case (.get, "/api/notes"):
            var matches = notes.filter {
                if let directory = query["directory"] { return $0.directory == directory }
                if let folder = query["folder"] { return $0.folder == folder }
                return true
            }
            // Every fixture note has the same timestamp.
            if query["sort"] == "updated" { matches.sort { $0.path < $1.path } }
            let offset = Int(query["offset"] ?? "0") ?? 0
            let limit = Int(query["limit"] ?? "50") ?? 50
            return try json(["notes": matches.dropFirst(max(0, offset)).prefix(max(0, limit)).map(summary),
                             "limit": limit, "offset": offset, "hasMore": offset + limit < matches.count])
        case (.post, "/api/notes/summaries"):
            let paths = Set(body["paths"] as? [String] ?? [])
            return try json(["notes": notes.filter { paths.contains($0.path) }.map(summary)])
        case (.post, "/api/notes/folders"):
            guard let path = body["path"] as? String, !path.isEmpty, JarvisNotesLogic.validFolder(path),
                  !inventory.contains(where: { $0 == path || $0.hasPrefix(path + "/") }) else {
                return try json(["error": "Synthetic folder conflict"], status: 409)
            }
            inventory.append(path)
            return try json(["path": path, "commit": String(repeating: "b", count: 40)])
        case (.get, "/api/notes/note"):
            guard let note = notes.first(where: { $0.path == query["path"] }) else { return try json(["error": "Synthetic note missing"], status: 404) }
            return try json(["path": note.path, "content": note.content, "sha": note.sha, "url": noteURL(note.path)])
        case (.post, "/api/notes"):
            guard let path = body["path"] as? String, let content = body["content"] as? String,
                  JarvisNotesLogic.validNotePath(path), !notes.contains(where: { $0.path == path }) else {
                return try json(["error": "Synthetic note conflict"], status: 409)
            }
            let note = Note(path: path, content: content)
            notes.append(note)
            if !note.directory.isEmpty, !inventory.contains(note.directory) { inventory.append(note.directory) }
            return try json(["path": path, "commit": String(repeating: "b", count: 40), "url": noteURL(path)])
        case (.put, "/api/notes/note"):
            guard let path = body["path"] as? String, let content = body["content"] as? String,
                  let index = notes.firstIndex(where: { $0.path == path }) else { return try json(["error": "Synthetic note missing"], status: 404) }
#if targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("--ui-test-notes-save-failure") {
                return try json(["error": "Synthetic save failure"], status: 400)
            }
            if ProcessInfo.processInfo.arguments.contains("--ui-test-notes-save-conflict"), !conflictApplied {
                // Another device edits the note after it was read: the first save finds a newer version.
                conflictApplied = true
                notes[index].content += "\nChanged on another device.\n"
                notes[index].sha = String(repeating: "c", count: 40)
            }
#endif
            guard body["sha"] as? String == notes[index].sha else {
                return try json(["error": "Synthetic conflict", "currentSha": notes[index].sha, "content": notes[index].content], status: 409)
            }
            notes[index].content = content
            notes[index].sha = String(repeating: "b", count: 40)
            return try json(["path": path, "commit": notes[index].sha, "url": noteURL(path)])
        case (.delete, "/api/notes/note"):
            guard let path = body["path"] as? String, let index = notes.firstIndex(where: { $0.path == path }) else {
                return try json(["error": "Synthetic note missing"], status: 404)
            }
            guard body["sha"] as? String == notes[index].sha else { return try json(["error": "Synthetic conflict"], status: 409) }
            notes.remove(at: index)
            return HTTPResponse(statusCode: 204, headers: [:], body: Data())
        case (.delete, "/api/vault/tasks"):
            guard let index = tasks.firstIndex(where: { ($0["path"] as? String) == (body["path"] as? String) && ($0["line"] as? Int) == (body["line"] as? Int) }) else {
                return try json(["error": "Synthetic task conflict"], status: 409)
            }
            tasks.remove(at: index)
            return HTTPResponse(statusCode: 204, headers: [:], body: Data())
        case (.get, "/api/knowledge/graph"):
            let pairs = [
                ("Work/Projects/release.md", "Personal/weekend.md"),
                ("Work/Projects/long-handbook.md", "Work/Planning agenda.md"),
                ("Work/Projects/long-handbook.md", "Work/Projects/release.md"),
            ]
            let linked: [[String: Any]] = pairs.flatMap { first, second -> [[String: Any]] in
                guard let from = notes.firstIndex(where: { $0.path == first }),
                      let to = notes.firstIndex(where: { $0.path == second }) else { return [] }
                return [["source": nodeID(from), "target": nodeID(to), "type": "link"],
                        ["source": nodeID(to), "target": nodeID(from), "type": "link"]]
            }
            return try json(["nodes": notes.enumerated().map { index, note in
                summary(note).merging(["id": nodeID(index), "degree": 0, "openTaskCount": 0]) { _, new in new }
            }, "edges": linked, "updatedAt": timestamp])
        case (.get, "/api/knowledge/search"):
            let q = query["q"] ?? ""
            return try json(["hits": notes.enumerated().filter { $0.element.title.localizedCaseInsensitiveContains(q) }
                .map { ["nodeId": nodeID($0.offset), "score": 1, "snippet": "Synthetic preview"] }])
        case (.get, "/api/vault/tasks"):
            let visible = tasks.filter { query["state"] == "all" || ($0["done"] as? Bool != true) }
            return try json(["items": visible, "readAt": timestamp, "today": "2026-11-05", "total": visible.count, "truncated": false])
        case (.post, "/api/vault/tasks"):
            let item: [String: Any] = ["id": nodeID(tasks.count + 100), "text": body["text"] ?? "Synthetic task", "done": false,
                "dueDate": body["due"] ?? NSNull(), "dueTime": body["time"] ?? NSNull(), "dueAt": NSNull(),
                "priority": body["priority"] ?? "normal", "path": body["scope"] as? String == "work" ? "Work/Work tasks.md" : "Personal/Personal tasks.md",
                "line": tasks.count + 1, "heading": NSNull(), "version": String(repeating: "a", count: 64)]
            tasks.append(item)
            return try json(item.merging(["commit": String(repeating: "b", count: 40)]) { _, new in new })
        case (.put, "/api/vault/tasks"):
            guard let index = tasks.firstIndex(where: { ($0["path"] as? String) == (body["path"] as? String) && ($0["line"] as? Int) == (body["line"] as? Int) }),
                  tasks[index]["version"] as? String == body["version"] as? String,
                  tasks[index]["text"] as? String == body["text"] as? String else {
                return try json(["error": "Synthetic task conflict"], status: 409)
            }
            tasks[index]["text"] = body["newText"]
            tasks[index]["dueDate"] = body["due"]
            tasks[index]["dueTime"] = body["time"]
            tasks[index]["priority"] = body["priority"]
            if let scope = body["scope"] { tasks[index]["scope"] = scope }
            tasks[index]["version"] = tasks[index]["version"] as? String == String(repeating: "b", count: 64)
                ? String(repeating: "c", count: 64) : String(repeating: "b", count: 64)
            return try json(tasks[index].merging(["commit": String(repeating: "b", count: 40)]) { _, new in new })
        case (.patch, "/api/vault/tasks"):
            guard let index = tasks.firstIndex(where: { ($0["path"] as? String) == (body["path"] as? String) && ($0["line"] as? Int) == (body["line"] as? Int) }) else {
                return try json(["error": "Synthetic task conflict"], status: 409)
            }
            tasks[index]["done"] = body["done"] ?? true
            return try json(tasks[index].merging(["commit": String(repeating: "b", count: 40)]) { _, new in new })
        default:
            return try json(["error": "Unsupported synthetic request"], status: 404)
        }
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse { throw JarvisNotesClientError.invalidRequest }
    private func summary(_ note: Note) -> [String: Any] {
        ["path": note.path, "title": note.title, "folder": note.folder, "directory": note.directory, "updatedAt": note.updatedAt]
    }
    private func nodeID(_ index: Int) -> String { String(format: "%064x", index + 1) }
    private func noteURL(_ path: String) -> String { "https://github.com/fixture/notes/blob/main/" + path }
    private func json(_ value: [String: Any], status: Int = 200) throws -> HTTPResponse {
        HTTPResponse(statusCode: status, headers: ["content-type": "application/json"], body: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]))
    }
}

private actor JarvisNotesPreviewTokenStore: TokenStore {
    func read() async throws -> String? { "preview.session_token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private actor JarvisNotesPreviewTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String {
        "preview.access_token"
    }

    func requestSignIn() async {}
}
