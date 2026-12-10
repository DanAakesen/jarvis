#if DEBUG
import JarvisCore
import SwiftUI

/// Debug builds only: the Notes Graph on its own page with a made-up vault of 990 notes in seven folders, so the
/// simulator captures can be compared with the card (`ScreenPhoneGraph`) and `graph2.js`. The titles, folders and
/// links are the card's own made-up content, generated the way `graph2.js` makes them; nothing comes from a real
/// vault. Real builds contain none of this. Launch arguments:
/// - `--graph-preview` opens it instead of the app.
/// - `--graph-state=rest|search|selected|zoomed` (default `rest`). `search` and `selected` search for
///   `--graph-query=<text>` (default `leg`); `selected` also taps the best linked match; `zoomed` pinches to 2.4 times.
struct JarvisNotesGraphPreviewScreen: View {
    private let state: String
    private let query: String
    private let graph = JarvisNotesGraphFixture.graph
    @State private var tab = "Graph"
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        func value(_ name: String) -> String? {
            arguments.first { $0.hasPrefix("--\(name)=") }.map { String($0.dropFirst(name.count + 3)) }
        }
        state = value("graph-state") ?? "rest"
        query = value("graph-query") ?? "leg"
    }

    private var isSearching: Bool { state == "search" || state == "selected" }

    private var matches: Set<String> {
        guard isSearching else { return [] }
        let q = query.lowercased()
        return Set(graph.nodes.filter { $0.title.lowercased().contains(q) }.map(\.id))
    }

    var body: some View {
        let palette = design.palette
        ZStack(alignment: .bottom) {
            JarvisScreenBackground().ignoresSafeArea()
            VStack(spacing: theme.spacing.medium) {
                HStack {
                    JarvisPageHeader(title: "Notes", language: .en).environment(\.jarvisHeaderSlot, .inline)
                    JarvisFreshness(state: .live, text: "\(graph.nodes.count.formatted()) items · \(linkCount.formatted()) links")
                        .padding(.trailing, theme.spacing.large)
                }
                JarvisNotesGraphView(
                    graph: graph, copy: JarvisNotesCopy(language: .en), onOpen: { _ in }, onShowList: {},
                    searchMatches: matches
                )
                .padding(.horizontal, theme.spacing.large)
            }
            Group {
                if isSearching {
                    JarvisSearchBar(text: .constant(query), placeholder: "Search", focusesOnAppear: false) {}
                        .overlay(alignment: .trailing) {
                            Text(verbatim: "\(matches.count) matches").jarvisType(.caption).foregroundStyle(palette.inkFaint)
                                // Clear of the bar's clear button and its touch target.
                                .padding(.trailing, theme.size.touchTarget + theme.spacing.xxxLarge)
                        }
                        .padding(.horizontal, theme.spacing.medium)
                } else {
                    JarvisFloatingBar(isHug: true, showsSearch: false) {
                        JarvisFloatingBarTabs(title: "Notes", items: ["Notes", "Tasks", "Graph"].map { JarvisTabItem(tag: $0, title: $0) },
                                              selection: $tab, isHug: true)
                        JarvisFloatingBarSeparator()
                        JarvisFloatingBarButton(title: "Search", systemImage: JarvisNotesGraphFixture.searchGlyph) {}
                    }
                }
            }
            // Where the bottom navigation would be.
            .padding(.bottom, theme.spacing.xxxLarge)
        }
    }

    private var linkCount: Int { graph.edges.count }
}

/// The card's made-up vault: `graph2.js`'s seven folders, their sizes and title lists, and its links (1.3 per note,
/// most inside the folder), drawn from the same seeded generator.
enum JarvisNotesGraphFixture {
    static let searchGlyph = "magnifyingglass"

    private static let kinds: [(String, Int, [String])] = [
        ("Work", 250, ["Planning notes", "Prepare planning agenda", "Planning", "Review PR 412", "Release review", "Budget 2027",
                       "Team", "Stand-up", "Hiring", "Q1 goals", "Roadmap", "Send invoice to client", "Retro notes", "Offsite",
                       "Interview notes"]),
        ("Daily", 210, ["Daily 2026-12-0", "Daily 2026-11-2", "Daily 2026-11-1", "Daily 2026-10-2", "Daily 2026-10-0"]),
        ("Home", 150, ["Kitchen renovation", "Send invoice to landlord", "Landlord", "Invoice on the 15th", "Car service",
                       "Call the garage", "House rules", "Insurance"]),
        ("Journal", 120, ["Trip ideas", "Reading list", "Family dinner", "Leg day after rest", "Sleep and mood", "Year in review",
                          "Gratitude", "Ideas"]),
        ("People", 60, ["Landlord", "Dentist clinic", "The garage", "Jonas", "Mette", "Team"]),
        ("Health", 110, ["Sleep week", "Leg session", "Leg day", "Gym: legs", "Move leg day to mornings", "Run 5 km", "Protein"]),
        ("Projects", 90, ["Jarvis", "Garden plan", "Planning the move", "Passport renewal", "Home network"]),
    ]

    static let graph: KnowledgeGraph = make()

    private static func make() -> KnowledgeGraph {
        var seed: UInt32 = 4711
        func random() -> Double {
            seed = seed &* 1_664_525 &+ 1_013_904_223
            return Double(seed) / 4_294_967_296
        }
        var nodes: [[String: Any]] = []
        var ranges: [Range<Int>] = []
        for (k, kind) in kinds.enumerated() {
            let start = nodes.count
            for i in 0..<kind.1 {
                var title = kind.2[Int(random() * Double(kind.2.count))]
                if k == 1 { title += String(Int(random() * 10)) }
                let id = String(format: "n%04d", nodes.count)
                nodes.append(["id": id, "path": "\(kind.0)/\(title).md", "title": title, "folder": kind.0, "directory": kind.0,
                              "updatedAt": String(format: "2026-12-%02dT09:00:00Z", 1 + (i * 7 + k) % 9), "degree": 0,
                              "openTaskCount": 0])
            }
            ranges.append(start..<nodes.count)
        }
        var edges: [[String: Any]] = []
        for range in ranges {
            let n = range.count
            for _ in 0..<Int((Double(n) * 1.3).rounded(.up)) {
                let a = range.lowerBound + Int(random() * Double(n))
                let b = random() < 0.78 ? range.lowerBound + Int(random() * Double(n)) : Int(random() * Double(nodes.count))
                if a != b { edges.append(["source": nodes[a]["id"] ?? "", "target": nodes[b]["id"] ?? "", "type": "link"]) }
            }
        }
        let body: [String: Any] = ["nodes": nodes, "edges": edges, "updatedAt": "2026-12-10T09:00:00Z"]
        guard let data = try? JSONSerialization.data(withJSONObject: body),
              let graph = try? JSONDecoder().decode(KnowledgeGraph.self, from: data) else {
            preconditionFailure("The Graph fixture must decode")
        }
        return graph
    }
}
#endif
