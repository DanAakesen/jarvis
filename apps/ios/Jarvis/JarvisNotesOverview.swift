import JarvisCore
import SwiftUI

enum JarvisNotesFolderPalette {
    static func color(_ folder: String) -> Color {
        switch folder.split(separator: "/").first?.lowercased() {
        case "work": JarvisPalette.shared.primaryColor
        case "personal": JarvisDesignTokens.notesFolderPersonal
        case "people": JarvisPalette.shared.primaryColor
        default: Color.secondary
        }
    }
}

/// Cluster colours for the graph: Work amber, Personal green, General muted violet, everything else neutral. Every
/// cluster also carries its folder name, so colour never carries the meaning alone.
enum JarvisNotesGraphPalette {
    static func color(_ scope: JarvisGraphScope) -> Color {
        switch scope {
        case .work: JarvisPalette.shared.primaryColor
        case .personal: JarvisDesignTokens.notesFolderPersonal
        case .general: JarvisDesignTokens.notesFolderGeneral
        case .other: Color.secondary
        }
    }
}
