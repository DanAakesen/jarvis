import Foundation

/// The tools of the note keyboard bar, in Obsidian's order.
public enum JarvisNoteTool: String, CaseIterable, Sendable, Identifiable {
    case undo, redo, linkNote, embedNote, tag, attach, heading, bold, italic, strikethrough, highlight, code, quote
    case comment, link, bulletList, numberedList, task, indent, outdent, table

    public var id: String { rawValue }
}

/// Which tools sit in the keyboard bar and in what order. The owner changes it in the bar's tool list; it is kept on
/// this device only. A tool that is not in the bar waits under "Not in the bar".
public struct JarvisNoteToolLayout: Equatable, Sendable {
    public static let defaultBar: [JarvisNoteTool] = JarvisNoteTool.allCases.filter { ![.indent, .outdent, .table].contains($0) }

    public private(set) var bar: [JarvisNoteTool]

    public init() { bar = Self.defaultBar }

    /// Reads a stored order. Unknown or repeated names are dropped; nothing stored means the default.
    public init(stored: [String]?) {
        guard let stored else { bar = Self.defaultBar; return }
        var seen = Set<JarvisNoteTool>()
        bar = stored.compactMap(JarvisNoteTool.init(rawValue:)).filter { seen.insert($0).inserted }
    }

    public var stored: [String] { bar.map(\.rawValue) }
    public var notInBar: [JarvisNoteTool] { JarvisNoteTool.allCases.filter { !bar.contains($0) } }
    public var isDefault: Bool { bar == Self.defaultBar }

    public mutating func remove(_ tool: JarvisNoteTool) { bar.removeAll { $0 == tool } }

    public mutating func add(_ tool: JarvisNoteTool) {
        if !bar.contains(tool) { bar.append(tool) }
    }

    public mutating func move(from source: IndexSet, to destination: Int) {
        let moving = source.map { bar[$0] }
        let before = source.filter { $0 < destination }.count
        var rest = bar
        for index in source.sorted(by: >) { rest.remove(at: index) }
        rest.insert(contentsOf: moving, at: min(max(destination - before, 0), rest.count))
        bar = rest
    }

    public mutating func reset() { bar = Self.defaultBar }
}
