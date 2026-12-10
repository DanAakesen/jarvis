import Foundation
import SwiftUI

#if targetEnvironment(simulator)
/// Simulator-only launch arguments for the CI screenshot captures of the open note:
/// `--screenshot-notes-state=note-<name>` after `--ui-test-navigation --screenshot-screen=notes --screenshot-notes-fixture`.
/// The list opens the fixture note first. Real builds contain none of this.
extension JarvisNotePageView {
    func applyScreenshotState() async {
        guard let state = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--screenshot-notes-state=note-") })?
            .dropFirst("--screenshot-notes-state=note-".count) else { return }
        try? await Task.sleep(for: .seconds(1))
        switch state {
        case "find":
            startFind()
            find = JarvisNoteFind(query: "the", index: 1)
        case "insert": forcesKeyboardBar = true
        case "attach": sheet = .attach
        case "link": sheet = .linkPicker(embed: false)
        case "embed": sheet = .linkPicker(embed: true)
        case "move": sheet = .move
        case "properties": sheet = .properties
        case "tools": sheet = .tools
        default: break
        }
    }
}
#else
extension JarvisNotePageView {
    func applyScreenshotState() async {}
}
#endif
