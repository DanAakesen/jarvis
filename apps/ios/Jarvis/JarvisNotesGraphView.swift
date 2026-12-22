import Combine
import JarvisCore
import SwiftUI

/// The Notes Graph (card `ScreenPhoneGraph`, behaviour `graph2.js`): the vault as a sphere, one colour per top-level
/// folder. It turns slowly; one finger turns it, a pinch zooms and brings out labels, a tap picks a point and opens its
/// card under the cloud. A search brings the matches to the front with their links. The folder chips under the cloud
/// hide or show a folder. The maths lives in `JarvisCore/Graph`; `JarvisNotesGraphScene` draws it.
struct JarvisNotesGraphView: View {
    let graph: KnowledgeGraph
    let copy: JarvisNotesCopy
    let onOpen: (KnowledgeGraphNode) async -> Void
    let onShowList: () -> Void
    var searchMatches: Set<String> = []
    /// Changes when the owner asks to recenter from the page menu.
    var recenterToken = 0

    private struct Prepared {
        let graph: KnowledgeGraph
        let sphere: JarvisGraphSphere
        let nodes: [KnowledgeGraphNode]
        let titles: [String]
    }

    /// The card's cloud: 360 pt wide and 352 pt high at rest, 300 pt high while a point's card is open.
    private static let restingAspect: CGFloat = 360.0 / 352.0
    private static let selectedAspect: CGFloat = 360.0 / 300.0

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisBackgroundPaused) private var isCovered
    @AppStorage(JarvisNeuralEffects.motionEnabledKey) private var motionEnabled = true
    @StateObject private var driver = JarvisGraphSphereDriver()
    @State private var prepared: Prepared?
    @State private var selectedID: String?
    @State private var hiddenKeys = Set<String>()
    @State private var isOnScreen = true
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled

    private var motion: JarvisGraphSphereMotion {
        JarvisGraphSphereMotion(scale: motionEnabled ? theme.motion.scale : 0, reduceMotion: reduceMotion)
    }

    /// The sphere on screen. A refreshed vault or a new scope keeps the last one until the new one is ready, so the
    /// picture never drops back to the loading view.
    private var current: Prepared? { prepared }

    var body: some View {
        Group {
            if let prepared = current {
                content(prepared)
            } else {
                JarvisLoadingPlaceholder(shape: .block, label: copy.loading)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .task(id: graph) { await prepare() }
        .onChange(of: searchMatches) { applySearch() }
        .onChange(of: hiddenKeys) { applySearch() }
        .onChange(of: recenterToken) { recenter() }
        .onAppear { isOnScreen = true }
        .onDisappear { isOnScreen = false }
        // The power notification arrives on any thread; state changes only on the main one.
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange).receive(on: DispatchQueue.main)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
            driver.setLowPower(lowPower)
        }
    }

    // MARK: Layout

    private func content(_ prepared: Prepared) -> some View {
        let sphere = prepared.sphere
        let hidden = hiddenFolders(sphere)
        let selected = selectedID.flatMap { sphere.indexByID[$0] }
        return VStack(spacing: theme.spacing.medium) {
            JarvisNotesGraphScene(
                driver: driver, motion: motion, hiddenFolders: hidden, selected: selected, titles: prepared.titles,
                isVisible: isOnScreen && !isCovered, lowPower: lowPower,
                onTap: { index in select(index.map { sphere.nodes[$0].id }, in: prepared) }
            )
            .aspectRatio(selected == nil ? Self.restingAspect : Self.selectedAspect, contentMode: .fit)
            .frame(maxWidth: .infinity)
            // The cloud reaches the edges of the screen, as on the card; it has no edge of its own.
            .padding(.horizontal, -theme.spacing.large)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(JarvisNotesGraphStrings.label(notes: sphere.nodes.count, folders: sphere.folders.count))
            .accessibilityHint(JarvisNotesGraphStrings.hint)
            .accessibilityAddTraits(.allowsDirectInteraction)
            .accessibilityIdentifier("notes.graph.canvas")
            .accessibilityAction(named: copy[.list]) { onShowList() }
            .accessibilityAction(named: copy[.recenter]) { recenter() }
            .accessibilityAction(named: JarvisNotesGraphStrings.turnLeft) { turn(by: 0.4) }
            .accessibilityAction(named: JarvisNotesGraphStrings.turnRight) { turn(by: -0.4) }
            .accessibilityAction(named: copy[.graphZoomIn]) { zoom(by: 1.4) }
            .accessibilityAction(named: copy[.graphZoomOut]) { zoom(by: 1 / 1.4) }

            if let selected, prepared.nodes.indices.contains(selected) {
                selectionCard(selected, in: prepared)
            } else if hidden.count == sphere.folders.count {
                JarvisEmptyState(title: JarvisNotesGraphStrings.allHidden, message: JarvisNotesGraphStrings.allHiddenMessage,
                                 actionTitle: JarvisNotesGraphStrings.showAll) { hiddenKeys = [] }
            } else {
                folderChips(prepared)
            }
        }
        .jarvisMotion(.slow, value: selected == nil)
    }

    // MARK: Folder chips

    /// The folders with their counts, largest first; while searching, only the folders with matches and how many.
    private func folderChips(_ prepared: Prepared) -> some View {
        let sphere = prepared.sphere
        let matches = matchCounts(sphere)
        let folders = sphere.folders.indices.filter { matches.isEmpty || matches[$0] != nil }
        // A vault with many top-level folders keeps every chip reachable: past three rows the chips scroll.
        let rowSpacing = JarvisNotesGraphChip.rowSpacing(theme)
        let shownHeight: CGFloat = theme.size.touchTarget * Self.chipRowsShown + rowSpacing * (Self.chipRowsShown - 1)
        return ScrollView {
            JarvisNotesGraphChipFlow(spacing: theme.spacing.compact, rowSpacing: rowSpacing) {
                ForEach(folders, id: \.self) { index in
                    let folder = sphere.folders[index]
                    let isOn = !hiddenKeys.contains(folder.key)
                    JarvisNotesGraphChip(
                        title: name(of: folder), swatch: swatch(folder.colorSlot), count: matches[index] ?? folder.count,
                        isOn: isOn, identifier: "notes.graph.folder.\(index)"
                    ) { toggle(folder.key) }
                    .accessibilityValue(isOn ? JarvisNotesGraphStrings.shown : JarvisNotesGraphStrings.hidden)
                }
            }
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.hidden)
        .frame(maxHeight: shownHeight)
    }

    private static let chipRowsShown: CGFloat = 3

    private func matchCounts(_ sphere: JarvisGraphSphere) -> [Int: Int] {
        var counts: [Int: Int] = [:]
        for id in searchMatches {
            if let index = sphere.indexByID[id] { counts[sphere.nodes[index].folder, default: 0] += 1 }
        }
        return counts
    }

    private func name(of folder: JarvisGraphSphere.Folder) -> String {
        folder.key.isEmpty ? copy.vaultRoot : folder.key
    }

    private func swatch(_ slot: Int) -> Color {
        let dark = JarvisGraphFolderPalette.dark, light = JarvisGraphFolderPalette.light
        let index = max(0, min(dark.count - 1, slot))
        return JarvisDesignPalette.adaptive(dark: dark[index], light: light[index])
    }

    private func hiddenFolders(_ sphere: JarvisGraphSphere) -> Set<Int> {
        Set(sphere.folders.indices.filter { hiddenKeys.contains(sphere.folders[$0].key) })
    }

    private func toggle(_ key: String) {
        if hiddenKeys.contains(key) { hiddenKeys.remove(key) } else { hiddenKeys.insert(key) }
        if let prepared = current, let selectedID, let index = prepared.sphere.indexByID[selectedID],
           hiddenKeys.contains(prepared.sphere.folders[prepared.sphere.nodes[index].folder].key) {
            select(nil, in: prepared)
        }
    }

    // MARK: Selection

    private func selectionCard(_ index: Int, in prepared: Prepared) -> some View {
        let sphere = prepared.sphere
        let node = prepared.nodes[index]
        let links = sphere.linked[index].map { other in
            (node: prepared.nodes[other], swatch: swatch(sphere.folders[sphere.nodes[other].folder].colorSlot))
        }
        return JarvisNotesGraphSelectionCard(
            node: node, swatch: swatch(sphere.folders[sphere.nodes[index].folder].colorSlot),
            linkCount: sphere.linked[index].count, links: links,
            onOpen: { Task { await onOpen(node) } },
            onSelect: { linked in
                hiddenKeys.remove(JarvisGraphSphere.folderKey(linked))
                select(linked.id, in: prepared)
            }
        )
    }

    private func select(_ id: String?, in prepared: Prepared) {
        guard id != selectedID else { return }
        selectedID = id
        let index = id.flatMap { prepared.sphere.indexByID[$0] }
        driver.state.focus(on: index, motion: motion)
        driver.invalidate()
        guard let index else { return }
        let node = prepared.nodes[index]
        let folder = name(of: prepared.sphere.folders[prepared.sphere.nodes[index].folder])
        AccessibilityNotification.Announcement(
            [node.title, folder, JarvisNotesGraphStrings.links(prepared.sphere.linked[index].count)].joined(separator: ", ")
        ).post()
    }

    // MARK: Camera

    private func turn(by radians: Double) {
        driver.state.turn(by: radians, motion: motion)
        driver.invalidate()
    }

    private func zoom(by factor: Double) {
        driver.state.setUserZoom(driver.state.userZoom * factor, motion: motion)
        driver.invalidate()
    }

    private func recenter() {
        selectedID = nil
        driver.state.recenter(motion: motion)
        driver.invalidate()
    }

    /// Matches in shown folders come to the front; clearing the search sends every point home.
    private func applySearch() {
        guard let sphere = current?.sphere else { return }
        let hidden = hiddenFolders(sphere)
        let indices = Set(searchMatches.compactMap { sphere.indexByID[$0] }.filter { !hidden.contains(sphere.nodes[$0].folder) })
        driver.state.search(indices, motion: motion)
        if let selectedID, let index = sphere.indexByID[selectedID] { driver.state.focus(on: index, motion: motion) }
        driver.invalidate()
    }

    private func prepare() async {
        let source = graph
        if prepared?.graph == source { return }
        let sphere = await Task.detached(priority: .userInitiated) { JarvisGraphSphere.make(source) }.value
        guard !Task.isCancelled else { return }
        let byID = Dictionary(source.nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let nodes = sphere.nodes.compactMap { byID[$0.id] }
        driver.load(sphere, lowPower: lowPower)
        prepared = Prepared(graph: source, sphere: sphere, nodes: nodes, titles: nodes.map(\.title))
        if let selectedID, sphere.indexByID[selectedID] == nil { self.selectedID = nil }
        hiddenKeys = hiddenKeys.filter { key in sphere.folders.contains { $0.key == key } }
        applySearch()
        #if DEBUG && targetEnvironment(simulator)
        applyScreenshotState()
        #endif
    }

    #if DEBUG && targetEnvironment(simulator)
    /// Simulator captures only (`JarvisNotesGraphPreviewScreen`): `--graph-state=selected` taps the best linked match,
    /// `--graph-state=zoomed` pinches to 2.4 times. Real builds contain none of this.
    private func applyScreenshotState() {
        guard let prepared = current else { return }
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--graph-state=selected") {
            let sphere = prepared.sphere
            let best = searchMatches.compactMap { sphere.indexByID[$0] }
                .max { (sphere.nodes[$0].degree, $1) < (sphere.nodes[$1].degree, $0) }
            select(best.map { sphere.nodes[$0].id }, in: prepared)
        } else if arguments.contains("--graph-state=zoomed") {
            zoom(by: 2.4)
        }
    }
    #endif
}
