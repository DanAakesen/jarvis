import Foundation

/// Simulator-only histories for native Chat block captures. Add --ui-test-chat-html to
/// --screenshot-chat-fixture for a short preview, an overflowing preview and surrounding messages.
enum JarvisChatBlockFixture {
    static var isEnabled: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("--ui-test-chat-blocks") || htmlEnabled || bubbleEnabled
#else
        false
#endif
    }

    private static var htmlEnabled: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("--ui-test-chat-html")
#else
        false
#endif
    }

    private static var bubbleEnabled: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("--ui-test-chat-bubble")
#else
        false
#endif
    }

    private static let source: [String: Any] = ["label": "Sample data", "issuedAt": "2026-11-16T16:02:00.000Z"]
    private static let hours = ["08:00", "11:00", "14:00", "17:00", "20:00"]

    private static func points(_ values: [Double?]) -> [[String: Any]] {
        zip(hours, values).map { ["x": $0, "y": $1 ?? NSNull()] as [String: Any] }
    }

    static var history: [[String: Any]] {
        if bubbleEnabled {
            return [
                message(id: "59", role: "jarvis", text: "Would you like to see tomorrow's schedule?", at: "2026-11-16T16:07:00Z"),
                message(id: "60", role: "dan", text: "Yes", at: "2026-11-16T16:07:15Z"),
            ]
        }
        if htmlEnabled {
            return [
                message(id: "54", role: "dan", text: "Show me the sample packing checklist.", at: "2026-11-16T16:04:00Z"),
                message(id: "55", role: "jarvis", text: "Here is the short checklist.", at: "2026-11-16T16:04:10Z",
                        blocks: [HTMLPreview.short.block]),
                message(id: "56", role: "dan", text: "Now show the full sample checklist.", at: "2026-11-16T16:05:00Z"),
                message(id: "57", role: "jarvis", text: "Here are all 30 sample items.", at: "2026-11-16T16:05:10Z",
                        blocks: [HTMLPreview.long.block]),
                message(id: "58", role: "dan", text: "I can see the conversation after the checklist.", at: "2026-11-16T16:06:00Z"),
            ]
        }
        return [
            message(id: "50", role: "dan", text: "Friday's forecast for Copenhagen?", at: "2026-11-16T16:01:50Z"),
            message(id: "51", role: "jarvis", text: "Here's the forecast for Copenhagen on Friday, 20 Nov.", at: "2026-11-16T16:02:00Z", blocks: [[
                "version": 1, "id": "5d0b2f9e-3c1a-4d57-8a5b-0f7f0b6a9c11", "type": "forecast",
                "title": "Copenhagen · Fri 20 Nov", "source": source,
                "summary": "Friday 20 November in Copenhagen: mostly cloudy, high 9 degrees Celsius, low 5 degrees Celsius.",
                "data": ["place": "Copenhagen", "date": "2026-11-20", "conditions": "Mostly cloudy",
                         "symbol": "cloudy", "highC": 9, "lowC": 5],
            ]]),
            message(id: "52", role: "dan", text: "Show me temperature and rain through the day.", at: "2026-11-16T16:02:30Z"),
            message(id: "53", role: "jarvis", text: "Midday is the warmest and driest.", at: "2026-11-16T16:02:40Z", blocks: [[
                "version": 1, "id": "6d0b2f9e-3c1a-4d57-8a5b-0f7f0b6a9c12", "type": "chart",
                "title": "Friday by hour", "source": source,
                "summary": "Temperature peaks at 9 degrees Celsius at 14:00. Rain probability is lowest, 10 percent, at 11:00 and 14:00, and highest, 40 percent, at 20:00.",
                "data": [
                    "xLabel": "Time of day",
                    "panels": [
                        ["title": "Temperature", "unit": "°C", "kind": "line",
                         "series": [["name": "Temperature", "points": points([6, 7, 9, 8, 6])]]],
                        ["title": "Rain probability", "unit": "%", "kind": "bar",
                         "series": [["name": "Rain probability", "points": points([20, 10, 10, 25, 40])]]],
                    ],
                ],
            ]]),
        ]
    }

    static func htmlArtifact(for url: URL) -> [String: Any]? {
        guard htmlEnabled, let preview = HTMLPreview(rawValue: url.lastPathComponent),
              url.path == "/api/factory/workspace-artifacts/html/\(preview.rawValue)" else { return nil }
        return preview.artifact
    }

    private enum HTMLPreview: String {
        case short = "354f5411-9127-4e8d-a3b6-46b4b3023ca1"
        case long = "354f5411-9127-4e8d-a3b6-46b4b3023ca2"

        var title: String { self == .short ? "Short sample checklist" : "Full sample checklist" }

        var block: [String: Any] {
            let view: [String: Any] = [
                "version": 1, "renderer": "html-app", "title": title,
                "source": ["id": "html_generation", "status": "complete"], "data": ["artifactId": rawValue],
            ]
            var block: [String: Any] = [
                "version": 1, "id": rawValue, "type": self == .short ? "view" : "voice-window", "title": title, "summary": title,
                "source": JarvisChatBlockFixture.source, "artifactVersion": 1, "data": ["view": view],
            ]
            if self == .short { block["windowId"] = "html-" + rawValue.replacingOccurrences(of: "-", with: "") }
            return block
        }

        var artifact: [String: Any] {
            let items = (1...(self == .short ? 1 : 30)).map { index in
                "<label><input type='checkbox'> Sample item \(index)</label>"
            }.joined()
            let html = """
            <!doctype html><html lang="en"><head><title>\(title)</title><style>
            body {margin:0;padding:8px} h2 {margin:0} label {display:block;padding:12px 0}
            </style></head><body><label>Level <input type="range" min="0" max="10" value="5"></label>\(items)</body></html>
            """
            return [
                "id": rawValue, "kind": "html", "title": title, "html": html, "sources": [],
                "createdAt": "2026-11-16T16:04:00.000Z", "pinned": false,
            ]
        }
    }

    private static func message(
        id: String, role: String, text: String, at: String, blocks: [[String: Any]] = []
    ) -> [String: Any] {
        [
            "id": id, "sessionId": "12", "channel": "chat", "language": "en", "role": role, "text": text,
            "at": at, "interrupted": false, "toolCalls": [], "attachments": [], "blocks": blocks,
        ]
    }
}
