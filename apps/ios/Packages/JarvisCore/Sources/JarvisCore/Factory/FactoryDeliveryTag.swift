import Foundation

/// One of the delivery counts as a tag: the one total that needs Dan, its two parts, and what is working, queued and
/// done.
public struct FactoryDeliveryTag: Equatable, Sendable, Identifiable {
    public enum Kind: Sendable { case needsYou, tests, decisions, working, queued, done }

    public let kind: Kind
    public let title: String
    /// The status colour of the dot; `nil` is off.
    public let role: JarvisFactoryColorRole?

    public var id: Kind { kind }

    init(_ kind: Kind, _ title: String, _ role: JarvisFactoryColorRole?) {
        self.kind = kind
        self.title = title
        self.role = role
    }

    /// The tags in reading order. The parts are listed only while something needs Dan.
    public static func counts(needsDan: Int, tests: Int, working: Int, queued: Int, done: Int) -> [FactoryDeliveryTag] {
        let tone = JarvisNeedsYouTone(decisions: needsDan, tests: tests)
        var tags = [FactoryDeliveryTag(
            .needsYou, JarvisWidgetPhrase.needsYou(needsDan + tests, language: .default),
            tone == .decision ? .decision : tone == .test ? .test : nil
        )]
        if needsDan + tests > 0 {
            tags.append(FactoryDeliveryTag(.tests, FactoryAwaitingTest.tests(tests), tests > 0 ? .test : nil))
            tags.append(FactoryDeliveryTag(
                .decisions, FactoryAwaitingTest.decisions(needsDan), needsDan > 0 ? .decision : nil
            ))
        }
        tags.append(FactoryDeliveryTag(.working, "\(working) working", .working))
        tags.append(FactoryDeliveryTag(.queued, "\(queued) queued", .queued))
        tags.append(FactoryDeliveryTag(.done, "\(done) done", .done))
        return tags
    }

    /// Which tags share a line, as indices into `widths`: all on one line when they fit, else the total with its
    /// `parts` over the rest, else the total, the parts and the rest apart, each wrapped as far as it needs.
    public static func lines(widths: [Double], parts: Int, spacing: Double, available: Double) -> [[Int]] {
        func fits(_ range: Range<Int>) -> Bool {
            // Half a point of slack for sizes rounded to pixels.
            range.reduce(0) { $0 + widths[$1] } + spacing * Double(max(range.count - 1, 0)) <= available + 0.5
        }
        guard !widths.isEmpty else { return [] }
        if fits(widths.indices) { return [Array(widths.indices)] }
        let head = min(1 + parts, widths.count)
        if fits(0..<head), fits(head..<widths.count) { return [Array(0..<head), Array(head..<widths.count)] }
        var lines: [[Int]] = []
        for group in [0..<1, 1..<head, head..<widths.count] where !group.isEmpty {
            var start = group.lowerBound
            for index in group.dropFirst() where !fits(start..<index + 1) {
                lines.append(Array(start..<index))
                start = index
            }
            lines.append(Array(start..<group.upperBound))
        }
        return lines
    }
}
