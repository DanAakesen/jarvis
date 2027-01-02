import Contacts
import ContactsUI
import JarvisCore
import SwiftUI

/// A targeted search of contacts already shared with Jarvis. Only value types cross the background boundary.
enum MessageRecipients {
    typealias Choice = JarvisMessageDraft.Choice
    typealias Matches = JarvisMessageDraft.Matches

    static func find(_ name: String, granted: [String]? = nil) async -> Matches {
        guard !name.isEmpty, !JarvisMessageDraft.isSelf(name) else { return Matches() }
        if let granted { return await cards(granted, name: name) }
        return await search(CNContact.predicateForContacts(matchingName: name), name: name, exact: true)
    }

    /// Dan's own card, read afresh for each draft: the one he chose or just shared, else the only card with his
    /// full signed-in name. `query` names him for sharing a card; `lost` marks a chosen card that gives no number.
    @MainActor
    static func findOwn(granted: [String]?, ownerName: () async -> String?) async
        -> (matches: Matches, query: String?, lost: Bool) {
        func fullName() async -> String? { await ownerName().flatMap(JarvisMessageDraft.fullName) }
        let saved = granted == nil ? await MessageOwnCard.read() : nil
        if let ids = granted ?? saved.map({ [$0] }) {
            // A chosen card that can't be read is never replaced by a name match.
            let matches = await cards(ids, name: "")
            guard matches.choices.isEmpty else { return (matches, nil, false) }
            return (matches, await fullName(), true)
        }
        guard let name = await fullName() else { return (Matches(), nil, false) }
        let predicate = CNContact.predicateForContacts(matchingName: name)
        return (await search(predicate, name: name, exact: true, fullNameOnly: true), name, false)
    }

    /// Whether Jarvis can read this card again later; a picker choice without Contacts access cannot.
    static func canRead(_ id: String) -> Bool {
        let access = CNContactStore.authorizationStatus(for: .contacts)
        let keys = [CNContactPhoneNumbersKey as CNKeyDescriptor]
        return (access == .authorized || access == .limited)
            && (try? CNContactStore().unifiedContact(withIdentifier: id, keysToFetch: keys)) != nil
    }

    /// Whether the chosen number is still on its card. A choice without a card was a one-time value.
    static func isCurrent(_ choice: Choice) async -> Bool {
        guard let id = choice.contactID else { return true }
        return await cards([id], name: choice.name).choices.contains { $0.number == choice.number }
    }

    private static func cards(_ ids: [String], name: String) async -> Matches {
        await search(CNContact.predicateForContacts(withIdentifiers: ids), name: name, exact: false)
    }

    private static func search(_ predicate: NSPredicate, name: String, exact: Bool,
                               fullNameOnly: Bool = false) async -> Matches {
        let access = CNContactStore.authorizationStatus(for: .contacts)
        guard access == .authorized || access == .limited else { return Matches() }
        return await Task.detached(priority: .userInitiated) {
            let keys = [CNContactGivenNameKey, CNContactMiddleNameKey, CNContactFamilyNameKey,
                        CNContactNicknameKey, CNContactPhoneNumbersKey] as [CNKeyDescriptor]
            guard let people = try? CNContactStore().unifiedContacts(matching: predicate, keysToFetch: keys) else {
                return Matches()
            }
            var choices: [Choice] = []
            var matched: [CNContact] = []
            for person in people {
                let full = [person.givenName, person.middleName, person.familyName].filter { !$0.isEmpty }.joined(separator: " ")
                let display = full.isEmpty ? person.nickname : full
                let short = [person.givenName, person.familyName].joined(separator: " ")
                let aliases = fullNameOnly ? [full, short] : [full, person.givenName, person.nickname, short]
                guard !exact || JarvisMessageDraft.matches(name, aliases: aliases) else { continue }
                matched.append(person)
                for phone in person.phoneNumbers {
                    let label = phone.label.map { CNLabeledValue<CNPhoneNumber>.localizedString(forLabel: $0) } ?? ""
                    let fallback = name.isEmpty ? phone.value.stringValue : name
                    guard let choice = Choice(name: display.isEmpty ? fallback : display, label: label,
                                              number: phone.value.stringValue, contactID: person.identifier)
                    else { continue }
                    choices.append(choice)
                }
            }
            // An owner lookup is unique among exact full names; other searches stay unsure about partial matches.
            let found = fullNameOnly ? matched : people
            return Matches(choices: choices, contactCount: found.count, numberCount: found.first?.phoneNumbers.count ?? 0)
        }.value
    }
}

/// The Contacts card Dan chose as himself. Only its identifier is kept, in this iPhone's Keychain.
enum MessageOwnCard {
    static func read() async -> String? {
        await store?.read(owner: owner())
    }

    static func save(_ contactID: String) async {
        try? await store?.save(contactID, owner: owner())
    }

    static func remove() async {
        try? await store?.remove()
    }

    private static var store: JarvisOwnCardStore? {
        (try? KeychainTokenStore(account: "messages-own-card")).map { JarvisOwnCardStore(storage: $0) }
    }

    private static func owner() async -> String? {
        guard let session = try? await KeychainTokenStore().readSession() else { return nil }
        // A sign-in saved by an older build carries no account ID. The server only issues sessions to its one owner.
        return session.ownerID.flatMap { $0.isEmpty ? nil : $0 } ?? "owner"
    }
}

/// A one-time choice, including when persistent Contacts access is denied.
struct MessagePhonePicker: UIViewControllerRepresentable {
    let chose: (JarvisMessageDraft.Choice?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(chose: chose) }

    func makeUIViewController(context: Context) -> CNContactPickerViewController {
        let picker = CNContactPickerViewController()
        picker.displayedPropertyKeys = [CNContactPhoneNumbersKey]
        picker.predicateForEnablingContact = NSPredicate(format: "phoneNumbers.@count > 0")
        picker.predicateForSelectionOfContact = NSPredicate(value: false)
        picker.predicateForSelectionOfProperty = NSPredicate(format: "key == %@", CNContactPhoneNumbersKey)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: CNContactPickerViewController, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, CNContactPickerDelegate {
        let chose: (JarvisMessageDraft.Choice?) -> Void
        init(chose: @escaping (JarvisMessageDraft.Choice?) -> Void) { self.chose = chose }
        func contactPickerDidCancel(_ picker: CNContactPickerViewController) { chose(nil) }
        func contactPicker(_ picker: CNContactPickerViewController, didSelect property: CNContactProperty) {
            guard let phone = property.value as? CNPhoneNumber else { chose(nil); return }
            let keys = CNContactFormatter.descriptorForRequiredKeys(for: .fullName)
            let name = property.contact.areKeysAvailable([keys])
                ? CNContactFormatter.string(from: property.contact, style: .fullName) : nil
            let label = property.label.map { CNLabeledValue<CNPhoneNumber>.localizedString(forLabel: $0) } ?? ""
            let id = property.contact.identifier
            chose(.init(name: name ?? phone.stringValue, label: label, number: phone.stringValue,
                        contactID: MessageRecipients.canRead(id) ? id : nil))
        }
    }
}
