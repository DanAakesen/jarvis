import JarvisCore
import SwiftUI

enum JarvisNotesFolderPalette {
    static var personal: Color { JarvisDesignPalette.current.positive }
    /// The General folder is neutral; the graph labels every cluster by name as well.
    static var general: Color { JarvisDesignPalette.current.inkMuted }

    static func color(_ folder: String) -> Color {
        switch folder.split(separator: "/").first?.lowercased() {
        case "work": JarvisDesignPalette.current.accent
        case "personal": JarvisNotesFolderPalette.personal
        case "people": JarvisDesignPalette.current.accent
        default: JarvisDesignPalette.current.inkMuted
        }
    }
}

/// Cluster colours for the graph: Work accent, Personal green, everything else neutral. Every cluster also carries
/// its folder name, so colour never carries the meaning alone.
enum JarvisNotesGraphPalette {
    static func color(_ scope: JarvisGraphScope) -> Color {
        switch scope {
        case .work: JarvisDesignPalette.current.accent
        case .personal: JarvisNotesFolderPalette.personal
        case .general: JarvisNotesFolderPalette.general
        case .other: JarvisDesignPalette.current.inkMuted
        }
    }
}
