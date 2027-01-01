import Contacts
import ContactsUI
import JarvisCore
import SwiftUI

/// A targeted search of contacts already shared with Jarvis. Only value types cross the background boundary.
enum MessageRecipients {
    typealias Choice = JarvisMessageDraft.Choice
    typealias Matches = JarvisMessageDraft.Matches

    static func find(_ name: String, granted: [String]? = nil) async -> Matches {
        let access = CNContactStore.authorizationStatus(for: .contacts)
        guard access == .authorized || access == .limited, !name.isEmpty, !JarvisMessageDraft.isSelf(name) else {
            return Matches()
        }
        return await Task.detached(priority: .userInitiated) {
            let keys = [CNContactGivenNameKey, CNContactMiddleNameKey, CNContactFamilyNameKey,
                        CNContactNicknameKey, CNContactPhoneNumbersKey] as [CNKeyDescriptor]
            let predicate = granted.map { CNContact.predicateForContacts(withIdentifiers: $0) }
                ?? CNContact.predicateForContacts(matchingName: name)
            guard let people = try? CNContactStore().unifiedContacts(matching: predicate, keysToFetch: keys) else {
                return Matches()
            }
            var choices: [Choice] = []
            for person in people {
                let full = [person.givenName, person.middleName, person.familyName].filter { !$0.isEmpty }.joined(separator: " ")
                let display = full.isEmpty ? person.nickname : full
                let aliases = [full, person.givenName, person.nickname, [person.givenName, person.familyName].joined(separator: " ")]
                guard granted != nil || JarvisMessageDraft.matches(name, aliases: aliases) else { continue }
                for phone in person.phoneNumbers {
                    let label = phone.label.map { CNLabeledValue<CNPhoneNumber>.localizedString(forLabel: $0) } ?? ""
                    guard let choice = Choice(name: display.isEmpty ? name : display, label: label, number: phone.value.stringValue)
                    else { continue }
                    choices.append(choice)
                }
            }
            return Matches(choices: choices, contactCount: people.count, numberCount: people.first?.phoneNumbers.count ?? 0)
        }.value
    }
}

/// The Keychain copy of Dan's own number for the signed-in owner. iOS offers no way to read it from the system.
enum MessageOwnNumber {
    static func read() async -> String? {
        await store?.read(owner: owner())
    }

    /// Saves the number Dan chose, or removes the saved one when nil.
    @discardableResult
    static func keep(_ number: String?) async -> Bool {
        guard let store else { return false }
        do {
            if let number { try await store.save(number, owner: owner()) } else { try await store.remove() }
            return true
        } catch {
            return false
        }
    }

    private static var store: JarvisOwnNumberStore? {
        (try? KeychainTokenStore(account: "messages-own-number")).map { JarvisOwnNumberStore(storage: $0) }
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
            chose(.init(name: name ?? phone.stringValue, label: label, number: phone.stringValue))
        }
    }
}
