import JarvisCore
import SwiftUI

enum JarvisNotesFolderPalette {
    static var personal: Color { JarvisDesignPalette.current.positive }

    static func color(_ folder: String) -> Color {
        switch folder.split(separator: "/").first?.lowercased() {
        case "work": JarvisDesignPalette.current.accent
        case "personal": JarvisNotesFolderPalette.personal
        case "people": JarvisDesignPalette.current.accent
        default: JarvisDesignPalette.current.inkMuted
        }
    }
}
