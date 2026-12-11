import Foundation

/// The Graph's folder colours, `--gk-1` to `--gk-7` in the design's `bundle.css`. Seven for the dark theme and seven
/// for the light theme, both approved by Dan on 2026-12-09; every pair passes the colour-blind check on its page.
/// They are handed out largest folder first; folders past the seventh share the last. Colour is never the only
/// sign: the folder is written on the chips and in a tapped point's card. They do not change with the accent theme.
/// Proposed for the shared token layer (`JarvisDesignTokens`); kept here until it has them.
public enum JarvisGraphFolderPalette {
    public static let dark: [JarvisRGBA] = hex(["#F29A3A", "#78C7FD", "#B74B21", "#3F7DF0", "#F1E9DC", "#8EF577", "#66927A"])
    public static let light: [JarvisRGBA] = hex(["#D86916", "#028EF0", "#621107", "#112182", "#141110", "#0E6303", "#638779"])

    public static func colors(_ mode: JarvisThemeMode) -> [JarvisRGBA] { mode == .dark ? dark : light }

    /// The warm white `graph2.js` mixes into the core light, the matches and their links (dark theme only).
    public static let coreWarm = JarvisRGBA(red: 255 / 255, green: 232 / 255, blue: 176 / 255)
    public static let litLink = JarvisRGBA(red: 255 / 255, green: 240 / 255, blue: 200 / 255)
    public static let litPoint = JarvisRGBA(red: 255 / 255, green: 244 / 255, blue: 214 / 255)

    private static func hex(_ values: [String]) -> [JarvisRGBA] {
        values.map { JarvisRGBA(hex: $0) ?? JarvisRGBA(red: 0.5, green: 0.5, blue: 0.5) }
    }
}
