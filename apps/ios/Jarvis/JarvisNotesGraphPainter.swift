import JarvisCore
import SwiftUI

/// One frame of the Graph, as the painter draws it: the sphere, its state, the points on screen and what is shown.
struct JarvisGraphSphereFrame {
    let sphere: JarvisGraphSphere
    let state: JarvisGraphSphereState
    let dust: [JarvisGraphSphere.Dust]
    let projection: JarvisGraphSphereProjection
    let points: [JarvisGraphSpherePoint]
    let radii: [Double]
    /// Points of hidden folders are neither drawn nor tappable.
    let visible: [Bool]
    let hiddenFolders: Set<Int>
    let selected: Int?
    let labels: [Int]
}

/// The Graph's colours for one appearance: the seven folder colours, the ink and the page, all from tokens.
struct JarvisGraphSphereColors {
    let folders: [JarvisRGBA]
    let ink: JarvisRGBA
    let page: JarvisRGBA
    let isDark: Bool

    init(palette: JarvisDesignPalette, scheme: ColorScheme) {
        let tokens = palette.tokens(scheme)
        isDark = scheme == .dark
        folders = JarvisGraphFolderPalette.colors(isDark ? .dark : .light)
        ink = tokens.ink
        page = tokens.page
    }

    func folder(_ slot: Int) -> JarvisRGBA { folders[max(0, min(folders.count - 1, slot))] }

    /// The core light's colour: the first folder colour, as in `graph2.js`.
    var core: JarvisRGBA { folders[0] }
}

/// Draws a frame exactly in `graph2.js`'s order: core light, dust, links, points, then labels. Dust, links and points
/// are gathered into one path per colour and opacity step, so a frame of about a thousand notes and 4,600 dust
/// specks is a few hundred draw calls. Additive light on the dark page, plain paint on the light one.
enum JarvisNotesGraphPainter {
    static func paint(_ context: inout GraphicsContext, frame: JarvisGraphSphereFrame, colors: JarvisGraphSphereColors,
                      labelFont: Font, titles: [String]) {
        let state = frame.state, projection = frame.projection, sphere = frame.sphere
        let dark = colors.isDark, fade = state.fade, real = state.realness
        context.opacity = state.presence
        context.blendMode = dark ? .plusLighter : .normal
        let core = colors.core
        let centre = CGPoint(x: projection.centerX, y: projection.centerY)

        // Core light.
        let coreRadius = projection.bodyRadius * projection.zoom * 0.3
        let coreAlpha = (dark ? 0.3 : 0.12) * (1 - fade * 0.6)
        context.fill(
            Path(ellipseIn: CGRect(x: centre.x - coreRadius, y: centre.y - coreRadius, width: coreRadius * 2, height: coreRadius * 2)),
            with: .radialGradient(Gradient(colors: [mix(core, JarvisGraphFolderPalette.coreWarm, 0.5).graphColor(coreAlpha), core.graphColor(0)]),
                                  center: centre, startRadius: 0, endRadius: coreRadius)
        )

        // Dust: no edge, thinning out into the page; it fades away as you zoom in.
        if real < 1 {
            var dust = Batch()
            let dot = projection.dustDotScale
            let away = (1 - fade * 0.5) * (1 - real) * (1 - real) * (dark ? 1 : 2)
            for speck in frame.dust where !frame.hiddenFolders.contains(speck.folder) {
                let p = projection.projectDust(speck.position)
                let far = speck.reach > 1 ? max(0, 1 - (speck.reach - 1) / 1.05) : 1
                let facing: Double = 0.38 + 0.5 * (p.depth / speck.reach + 1) / 2
                let alpha: Double = speck.alpha * far * far * facing * away
                let r = speck.size * dot
                dust.add(sphere.folders[speck.folder].colorSlot, alpha: alpha) {
                    $0.addEllipse(in: CGRect(x: p.x - r, y: p.y - r, width: r * 2, height: r * 2))
                }
            }
            dust.fill(&context) { mix(colors.folder($0), core, 0.5) }
        }

        // Links: fine filaments bent toward the core. Both ends of a lit link are matches (or the tapped point).
        var lines = Batch()
        let hits = state.hits
        for link in sphere.links where frame.visible[link.a] && frame.visible[link.b] {
            let a = frame.points[link.a], b = frame.points[link.b]
            let selectedLink = frame.selected.map { $0 == link.a || $0 == link.b } ?? false
            let lit = (hits[link.a] && hits[link.b]) || selectedLink
            let half = !lit && (hits[link.a] || hits[link.b])
            let depthShare: Double = 0.05 + 0.05 * (a.depth + b.depth + 2) / 4
            let dimming: Double = half ? 0.92 : 0.6
            let litStrength: Double = selectedLink ? 1 : fade
            var alpha: Double = depthShare * (1 - fade * dimming)
            if lit { alpha += litStrength * 0.5 }
            if link.isSimilarity { alpha *= 0.5 }
            guard alpha >= 0.012 else { continue }
            let mid = CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2)
            let control = CGPoint(x: mid.x + (centre.x - mid.x) * 0.3, y: mid.y + (centre.y - mid.y) * 0.3)
            let slot = sphere.folders[sphere.nodes[link.a].folder].colorSlot
            lines.add(slot * 2 + (lit ? 1 : 0), alpha: alpha * (dark ? 1 : 1.8)) {
                $0.move(to: CGPoint(x: a.x, y: a.y))
                $0.addQuadCurve(to: CGPoint(x: b.x, y: b.y), control: control)
            }
        }
        lines.stroke(&context, width: 0.7) { key in
            let colour = colors.folder(key / 2)
            return key % 2 == 1 ? mix(colour, JarvisGraphFolderPalette.litLink, 0.4) : colour
        }

        // Points, larger with more links; matches and the tapped point full and haloed.
        var halos = Batch(), dots = Batch()
        let width = projection.width, height = projection.height
        for (index, node) in sphere.nodes.enumerated() where frame.visible[index] {
            let p = frame.points[index], r = frame.radii[index]
            guard p.x > -r - 20, p.y > -r - 20, p.x < width + r + 20, p.y < height + r + 20 else { continue }
            let slot = sphere.folders[node.folder].colorSlot
            let marked = hits[index] || index == frame.selected
            if marked {
                let halo = r * 2.6 + sin(state.time * 3 + Double(index)) * 1.2
                halos.add(slot, alpha: 0.22) {
                    $0.addEllipse(in: CGRect(x: p.x - halo, y: p.y - halo, width: halo * 2, height: halo * 2))
                }
            }
            let front: Double = 0.35 + 0.65 * (p.depth + 1) / 2
            let alpha: Double = marked ? 1 : node.brightness * front * (1 - fade * 0.7)
            dots.add(slot * 2 + (marked ? 1 : 0), alpha: alpha * (dark ? 1 : 1.3)) {
                $0.addEllipse(in: CGRect(x: p.x - r, y: p.y - r, width: r * 2, height: r * 2))
            }
        }
        halos.fill(&context) { colors.folder($0) }
        dots.fill(&context) { key in
            let colour = colors.folder(key / 2)
            return key % 2 == 1 && dark ? mix(colour, JarvisGraphFolderPalette.litPoint, 0.35) : colour
        }

        // Labels on a plate of the page colour, ink text.
        context.blendMode = .normal
        let strength = state.labelStrength
        var shown = frame.labels.map { ($0, strength) }
        if let selected = frame.selected, frame.visible.indices.contains(selected), frame.visible[selected],
           !frame.labels.contains(selected) {
            shown.append((selected, 1))
        }
        for (index, alpha) in shown where titles.indices.contains(index) && alpha > 0.02 {
            let p = frame.points[index]
            let text = context.resolve(Text(verbatim: titles[index]).font(labelFont).foregroundStyle(colors.ink.graphColor(alpha)))
            let size = text.measure(in: CGSize(width: max(0, width - p.x - 14), height: 18))
            context.fill(Path(CGRect(x: p.x + 9, y: p.y - 9, width: size.width + 10, height: 18)),
                         with: .color(colors.page.graphColor((dark ? 0.78 : 0.86) * alpha)))
            context.draw(text, at: CGPoint(x: p.x + 14, y: p.y + 0.5), anchor: .leading)
        }
    }

    static func mix(_ a: JarvisRGBA, _ b: JarvisRGBA, _ t: Double) -> JarvisRGBA {
        JarvisRGBA(red: a.red + (b.red - a.red) * t, green: a.green + (b.green - a.green) * t,
                   blue: a.blue + (b.blue - a.blue) * t)
    }

    /// Paths gathered by colour key and a square-root opacity step.
    private struct Batch {
        static let steps = 24.0
        private var paths: [Int: Path] = [:]

        mutating func add(_ colour: Int, alpha: Double, _ draw: (inout Path) -> Void) {
            let step = Int((min(1, max(0, alpha)).squareRoot() * Self.steps).rounded())
            guard step > 0 else { return }
            draw(&paths[colour << 8 | step, default: Path()])
        }

        private func each(_ body: (Path, Int, Double) -> Void) {
            for key in paths.keys.sorted() {
                guard let path = paths[key] else { continue }
                let step = Double(key & 0xFF) / Self.steps
                body(path, key >> 8, step * step)
            }
        }

        func fill(_ context: inout GraphicsContext, colour: (Int) -> JarvisRGBA) {
            each { path, key, alpha in context.fill(path, with: .color(colour(key).graphColor(alpha))) }
        }

        func stroke(_ context: inout GraphicsContext, width: CGFloat, colour: (Int) -> JarvisRGBA) {
            each { path, key, alpha in context.stroke(path, with: .color(colour(key).graphColor(alpha)), lineWidth: width) }
        }
    }
}

extension JarvisRGBA {
    func graphColor(_ opacity: Double) -> Color {
        Color(.sRGB, red: red, green: green, blue: blue, opacity: max(0, min(1, opacity)))
    }
}
