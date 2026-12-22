import Foundation
import JarvisCore

/// Copy for the redesigned Notes screens. The app has one language today; these join the localisation table when a
/// second language is added.
extension JarvisNotesCopy {
    var allNotes: String { "All notes" }
    var thisWeek: String { "This week" }
    var deletedToast: String { "Deleted" }
    var emptyListTitle: String { "No notes yet." }
    var emptyListMessage: String { "Write the first one. It is saved to your vault." }
    var newNoteAction: String { "New note" }
    var offlineTitle: String { "Offline." }
    var offlineMessage: String { "Showing the list you loaded last." }
    var refreshFailedTitle: String { "Could not refresh the notes." }
    var refreshFailedMessage: String { "Showing the list from your last visit." }
    var findInNote: String { "Find in note" }
    var rename: String { "Rename" }
    var moveToFolder: String { "Move to folder" }
    var duplicate: String { "Duplicate" }
    var properties: String { "Properties" }
    var deleteAction: String { "Delete" }
    var newFolderRow: String { "New folder" }
    var notUnavailable: String { "Not available yet" }
    var untitled: String { "Untitled" }
    var savedKept: String { "Kept on this phone." }
    var waitingToBeSent: String { "Waiting to be sent" }
    var draftNeedsYou: String { "Needs you" }
    var discardChanges: String { "Discard unsaved changes" }
    var discardChangesTitle: String { "Discard unsaved changes?" }
    var discardChangesMessage: String { "The text kept on this phone is deleted. The saved note does not change." }
    var draftNotKept: String { "Could not keep your changes on this phone. Stay on this page until they are saved." }
    var discardDraft: String { "Discard draft" }
    var newNoteDraftsTitle: String { "Not sent yet" }
    func changesWaiting(_ count: Int) -> String {
        count == 1 ? "1 change waiting to be sent" : "\(count) changes waiting to be sent"
    }
    var tagSuggestionsUnavailable: String { "Tag suggestions are not available yet." }
    var attachUnavailableTitle: String { "Attachments are not available yet." }
    var attachUnavailableMessage: String { "The vault cannot store files from the app yet, so nothing is attached." }
    var linkPickerEmpty: String { "No other notes to link to." }

    func groupTitle(_ kind: JarvisNoteGroupKind) -> String {
        switch kind {
        case .pinned: pinned
        case .today: today
        case .week: thisWeek
        case .earlier: earlier
        }
    }

    func emptyFolderTitle(_ folder: String) -> String { "No notes in \(folder) yet." }
    func movedTo(_ folder: String) -> String { "Moved to \(folder)" }
    func savedAt(_ time: String) -> String { "Saved \(time)" }
    func saveFailed(_ title: String) -> String { "Could not save \u{201C}\(title)\u{201D}. Kept on this phone." }
    /// The server refused the text itself. Says why it usually happens without quoting any of the note.
    var saveRefused: String {
        "The server refused this version, so nothing was saved. It is kept on this phone. A password, key or code in the note is the usual cause: change that part and the note saves."
    }
    var refusedState: String { "Refused" }
    var foldersTitle: String { "Folders" }
    var tagsTitle: String { "Tags" }
    func folderNoteCount(_ count: Int) -> String { count == 1 ? "1 note" : "\(count) notes" }
    func backTo(_ place: String) -> String { "Back to \(place)" }
    var saveAgain: String { "Try again" }
    func matchCount(_ current: Int, of total: Int) -> String { total == 0 ? "No matches" : "\(current) of \(total)" }
    func graphMatches(_ total: Int) -> String { total == 1 ? "1 match" : "\(total) matches" }
    func graphCounts(items: Int, links: Int) -> String {
        "\(items.formatted()) \(items == 1 ? "item" : "items") · \(links.formatted()) \(links == 1 ? "link" : "links")"
    }
    func toolsInBar(_ count: Int, of total: Int) -> String { "\(count) of \(total) tools in the bar" }
}
