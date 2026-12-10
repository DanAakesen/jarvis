import Foundation

/// The vault as a sphere (`.agents/skills/jarvis-design/reference/assets/graph2.js`, card `ScreenPhoneGraph`): every
/// note is a point, each top-level folder gathers in its own region of a round body, a few points sit outside it, and
/// links run through the middle. A pure function of the real graph: the same vault always gives the same picture, a
/// note's place comes from a hash of its id, never from its position in a list.
public struct JarvisGraphSphere: Equatable, Sendable {
    /// The design hands out seven folder colours; an eighth folder and beyond share the last as "Other".
    public static let folderColorCount = 7

    public struct Folder: Equatable, Sendable {
        /// The top-level folder as read from the vault; "" for notes at the vault root.
        public let key: String
        public let count: Int
        /// Which of the seven folder colours it wears (0...6).
        public let colorSlot: Int
    }

    public struct Node: Equatable, Sendable {
        public let id: String
        /// Where the note rests. Search moves points away from here and back.
        public let home: JarvisVec3
        public let folder: Int
        /// Explicit links to notes in this graph. A point with more links is larger.
        public let degree: Int
        /// 0.45...1, so the cloud is not one flat brightness.
        public let brightness: Double
    }

    public struct Link: Equatable, Sendable {
        public let a: Int
        public let b: Int
        /// A similarity edge, not a link the owner wrote. Drawn fainter and never counted as a link.
        public let isSimilarity: Bool
    }

    /// Loose dust that stands for nothing: it gives the body no edge and fades away when zoomed in.
    public struct Dust: Equatable, Sendable {
        public let position: JarvisVec3
        public let alpha: Double
        public let size: Double
        /// Distance from the centre; dust beyond 1 thins out into the page.
        public let reach: Double
        public let folder: Int
    }

    public let nodes: [Node]
    /// Largest folder first; ties by name.
    public let folders: [Folder]
    public let links: [Link]
    /// Explicit links of each note, most linked first.
    public let linked: [[Int]]
    public let indexByID: [String: Int]
    public var linkCount: Int { links.reduce(0) { $0 + ($1.isSimilarity ? 0 : 1) } }

    public static let empty = JarvisGraphSphere(nodes: [], folders: [], links: [], linked: [], indexByID: [:])

    public static func folderKey(_ node: KnowledgeGraphNode) -> String {
        node.folder.split(separator: "/").first.map(String.init) ?? ""
    }

    public static func make(_ graph: KnowledgeGraph) -> JarvisGraphSphere {
        var seen = Set<String>()
        let source = graph.nodes.sorted { $0.id < $1.id }.filter { seen.insert($0.id).inserted }
        guard !source.isEmpty else { return .empty }

        var counts: [String: Int] = [:]
        for node in source { counts[folderKey(node), default: 0] += 1 }
        let order = counts.sorted { $0.value != $1.value ? $0.value > $1.value : $0.key < $1.key }
        let folders = order.enumerated().map { index, entry in
            Folder(key: entry.key, count: entry.value, colorSlot: min(index, folderColorCount - 1))
        }
        let folderIndex = Dictionary(uniqueKeysWithValues: folders.enumerated().map { ($1.key, $0) })
        let centres = folders.indices.map { subCentres(folder: $0, of: folders.count, key: folders[$0].key) }

        let indexByID = Dictionary(uniqueKeysWithValues: source.enumerated().map { ($1.id, $0) })
        let links = resolvedLinks(graph.edges, indexByID: indexByID)
        var linked = [[Int]](repeating: [], count: source.count)
        for link in links where !link.isSimilarity {
            linked[link.a].append(link.b)
            linked[link.b].append(link.a)
        }

        let nodes = source.enumerated().map { index, node -> Node in
            let folder = folderIndex[folderKey(node)] ?? 0
            let seed = JarvisGraphHash.hash(node.id)
            let options = centres[folder]
            let centre = options[min(options.count - 1, Int(JarvisGraphHash.unit(seed, 1) * Double(options.count)))]
            let spread = 0.1 + JarvisGraphHash.unit(seed, 2) * JarvisGraphHash.unit(seed, 3) * 0.42
            let direction = unit(centre + JarvisVec3(gauss(seed, 10), gauss(seed, 20), gauss(seed, 30)) * spread)
            // About one point in seven sits outside the body, so it reads as a small universe with no edge.
            let outside = JarvisGraphHash.unit(seed, 4) < 0.15
            let reach = outside
                ? 1 + JarvisGraphHash.unit(seed, 5) * JarvisGraphHash.unit(seed, 6) * 0.85
                : 0.62 + JarvisGraphHash.unit(seed, 7).squareRoot() * 0.36
            return Node(id: node.id, home: direction * reach, folder: folder, degree: linked[index].count,
                        brightness: 0.45 + JarvisGraphHash.unit(seed, 8) * 0.55)
        }
        for index in linked.indices {
            linked[index].sort { nodes[$0].degree != nodes[$1].degree ? nodes[$0].degree > nodes[$1].degree : $0 < $1 }
        }
        return JarvisGraphSphere(nodes: nodes, folders: folders, links: links, linked: linked, indexByID: indexByID)
    }

    /// `count` dust points on a golden spiral, coloured by the folders. The same count always gives the same dust.
    public static func dust(count: Int, folders: Int) -> [Dust] {
        guard count > 0, folders > 0 else { return [] }
        return (0..<count).map { index in
            let seed = JarvisGraphHash.mix(UInt64(index) &+ 0x5EED)
            let y = 1 - 2 * (Double(index) + 0.5) / Double(count)
            let ring = (1 - y * y).squareRoot(), angle = Double(index) * goldenAngle
            let reach = 0.5 + pow(JarvisGraphHash.unit(seed, 1), 1.35) * 1.5
            return Dust(position: JarvisVec3(cos(angle) * ring * reach, y * reach, sin(angle) * ring * reach),
                        alpha: 0.3 + JarvisGraphHash.unit(seed, 2) * 0.7, size: 0.4 + JarvisGraphHash.unit(seed, 3) * 0.8,
                        reach: reach, folder: min(folders - 1, Int(JarvisGraphHash.unit(seed, 4) * Double(folders))))
        }
    }

    static let goldenAngle = 2.399963

    /// Each folder's region: a direction on a golden spiral (the largest folder first), split into two to four
    /// nearby centres so a folder is a cloud, not a ball.
    static func subCentres(folder: Int, of count: Int, key: String) -> [JarvisVec3] {
        let y = 1 - 2 * (Double(folder) + 0.5) / Double(count)
        let ring = (1 - y * y).squareRoot(), angle = Double(folder) * goldenAngle
        let base = JarvisVec3(cos(angle) * ring, y * 0.9, sin(angle) * ring)
        let seed = JarvisGraphHash.hash("folder:" + key)
        let parts = 2 + min(2, Int(JarvisGraphHash.unit(seed, 1) * 3))
        return (0..<parts).map { part in
            let salt = UInt64(100 + part * 10)
            return unit(base + JarvisVec3(gauss(seed, salt), gauss(seed, salt + 4), gauss(seed, salt + 8)) * 0.45)
        }
    }

    /// `graph2.js`'s rough bell curve: four uniform numbers, centred and scaled.
    static func gauss(_ seed: UInt64, _ salt: UInt64) -> Double {
        (JarvisGraphHash.unit(seed, salt) + JarvisGraphHash.unit(seed, salt + 1) + JarvisGraphHash.unit(seed, salt + 2)
            + JarvisGraphHash.unit(seed, salt + 3) - 2) * 0.9
    }

    static func unit(_ v: JarvisVec3) -> JarvisVec3 {
        let length = v.length
        return length > 1e-12 ? v * (1 / length) : JarvisVec3(1, 0, 0)
    }

    /// Real edges only: unknown ends and self links are dropped, a pair is drawn once and a written link wins over a
    /// similarity edge between the same notes.
    static func resolvedLinks(_ edges: [KnowledgeGraphEdge], indexByID: [String: Int]) -> [Link] {
        struct Pair: Hashable {
            let a: Int
            let b: Int
        }
        var byPair: [Pair: Bool] = [:]
        for edge in edges {
            guard let a = indexByID[edge.source], let b = indexByID[edge.target], a != b else { continue }
            let pair = Pair(a: min(a, b), b: max(a, b))
            let similar = edge.type == .similar
            byPair[pair] = (byPair[pair] ?? true) && similar
        }
        return byPair.map { Link(a: $0.key.a, b: $0.key.b, isSimilarity: $0.value) }
            .sorted { ($0.a, $0.b) < ($1.a, $1.b) }
    }
}
