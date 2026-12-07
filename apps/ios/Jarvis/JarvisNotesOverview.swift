import JarvisCore
import SwiftUI
import UIKit

enum JarvisNotesFolderPalette {
    static let personal = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 61.0 / 255, green: 220.0 / 255, blue: 132.0 / 255, alpha: 1)
            : UIColor(red: 45.0 / 255, green: 179.0 / 255, blue: 93.0 / 255, alpha: 1)
    })
    /// The General folder's muted violet; the graph labels every cluster by name as well.
    static let general = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 182.0 / 255, green: 156.0 / 255, blue: 1, alpha: 1)
            : UIColor(red: 111.0 / 255, green: 79.0 / 255, blue: 214.0 / 255, alpha: 1)
    })

    static func color(_ folder: String) -> Color {
        switch folder.split(separator: "/").first?.lowercased() {
        case "work": JarvisPalette.shared.primaryColor
        case "personal": JarvisNotesFolderPalette.personal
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
        case .personal: JarvisNotesFolderPalette.personal
        case .general: JarvisNotesFolderPalette.general
        case .other: Color.secondary
        }
    }
}
