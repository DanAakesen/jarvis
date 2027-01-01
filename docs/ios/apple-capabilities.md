# Apple capabilities

Portal capability, checked-in entitlement, successful signing and device acceptance are separate.

| Capability | Current evidence |
| --- | --- |
| Push and App Groups | iPhone and Watch targets use the relevant app groups and entitlements. The backend references protected APNs signing configuration; successful readiness or an upload does not prove an alert reached a phone or Watch. |
| Time Sensitive Notifications | The iPhone target requests `com.apple.developer.usernotifications.time-sensitive`. Verify the matching provisioning profile, notification permissions and Focus on device. The [server payload](integration-contract.md#reminder-buttons-and-focus) alone cannot establish delivery. |
| HealthKit | iPhone syncs HealthKit. The Watch reads daily steps from local HealthKit when authorised and uses them to refresh its signed-in paired-phone snapshot. The step reader does not write to HealthKit. |
| CarPlay Voice Based Conversation | iOS 26.4+. TestFlight signing verifies the entitlement in both the iPhone app and its provisioning profile. Car audio and template interactions are **not accepted on device**. |
| Maps and Location | Native MapKit keeps its foreground precise-location flow, using When In Use permission or a supplied starting address. Proactive coarse movement updates are off by default and require an explicit in-app switch; the app never requests Always authorization. People can choose Always themselves in iPhone Location Settings to let iOS relaunch Jarvis for significant changes. Portal routing-app capability is separate. Directions from a nearby result is confirmed; nearest-business and departure estimates are **not accepted on device**. |
| Associated Domains, Push to Talk, WeatherKit | Owner-reported portal enablement. Target coverage and service integration need verification before implementation. |
| Apple Reminders (EventKit) | iPhone only. `NSRemindersFullAccessUsageDescription`; access is requested only by **Connect** in Settings. Only the chosen list is read, and only title and completion are written. **Not accepted on device**: permission, shared-list edits, identifier stability after iCloud sync, recurring-item completion and writes while locked. |
| Silent grocery push | `remote-notification` background mode. A `{"aps":{"content-available":1},"groceries":true}` push wakes the linked iPhone; the app registers for it without asking for alert permission and sends that token only with its grocery link. iOS may delay or drop silent pushes (and does not deliver them after a force-quit), so foreground catch-up stays the guarantee. **Not accepted on device**. |

See the [checked-in target definitions](../../apps/ios/project.yml), [integration contract](integration-contract.md), and [current TestFlight checks](../../PLAN.md#next-steps-and-blockers). Never put team, signing-key or real device identifiers here.

## Messages from Chat and Live

A Jarvis broadcast closes private review. Before the sheet shows content and until it dismisses, the broadcast extension withholds frames and the app skips reads, including during Contacts and Messages. Both Live and general shares (Chat, Voice or Control Center) keep their owner and heartbeat. [Scene capture](https://developer.apple.com/documentation/swiftui/protecting-sensitive-content-when-screen-sharing) alone does not identify a Jarvis broadcast. Unrelated mirroring or recording leaves the draft open and may show it.

Use the signed-in, unlocked iPhone, with Jarvis screen sharing off. A name searches contacts already shared with Jarvis. [ContactAccessButton](https://developer.apple.com/documentation/contactsui/contactaccessbutton) lets the owner share a matching contact. [CNContactPickerViewController](https://developer.apple.com/documentation/contactsui/cncontactpickerviewcontroller) offers a one-time number choice without address book permission. A supplied phone number needs no lookup.

Review the recipient, number and text in Jarvis. Correct the preview, cancel, or approve it to open [MFMessageComposeViewController](https://developer.apple.com/documentation/messageui/mfmessagecomposeviewcontroller). The user can change both fields and decides Send or Cancel. The delegate can report cancellation, failure or submission to Messages. Delivery, the final edited content and conversation history are unavailable. A missing result remains unconfirmed.

Type during a call and revise, approve or cancel by voice on the same call. The phone applies the change to the visible revision before acknowledging it. If that call ends while Apple’s editor is on screen, the user can finish there. A different call or account cannot take over. History shows the redacted outcome on the original Messages step.

**Real iPhone check, pending.** Use only fictional contacts and Cancel. Ask in Live to draft a message to Alex about running ten minutes late. Check a unique match, duplicate names, multiple numbers and a denied lookup. Correct the name or number and dictate a new time. Say “send it”, verify the final version in Apple’s editor, edit there and cancel. Check one cancellation in the original conversation, then speak again on the same call. Repeat from typed Chat during Live with a fictional number. Check spoken cancellation, a lock, a dropped or changed call and a reconnect. A stale request must never reopen the editor. Compare mirroring with starting a Jarvis broadcast mid-review, in the picker and in the composer. Check the first and last shared frames for private content.

For a text to yourself, ask in Danish (“skriv til mig selv”), give the text in the next turn and check that no contact search runs. Type or pick your number, remember it, cancel in Apple’s editor, then ask again in English (“text myself”) and check it is filled in. Leave the app while the preview is open and return: it must still be there and Chat must still say sending is unconfirmed. Forget the number at the end.

## Shortcuts and Messages handoff

What Apple publicly supports:

- [x-callback-url](https://support.apple.com/guide/shortcuts/use-x-callback-url-apdcd7f20a6f/ios): an app runs a named shortcut and gets `x-success` (with `result`), `x-cancel` or `x-error` (with `errorMessage`). No callback is documented for a missing shortcut.
- [`sms:` links](https://developer.apple.com/library/archive/featuredarticles/iPhoneURLScheme_Reference/SMSLinks/SMSLinks.html) open Messages. They carry no message text and Messages reports nothing back.
- Shortcuts 26 added Messages [Find Conversation and Find Message](https://support.apple.com/en-gu/125148). The proof does not use them, because they read real messages.

Dan verified that the [diagnostic link](../architecture.md#iphone-messages-handoff-proof) opens a blank SMS on his iPhone. This establishes only the blank handoff. The call round trip and chooser below are separate checks. No shortcut is required for the Chat or Live flow above.

Apple documents [Send Message with Show When Run off](https://support.apple.com/en-us/101583). A shortcut completion callback alone cannot establish that Messages accepted the intended recipient and text. Jarvis does not automate Send. [Voice Control](https://support.apple.com/en-au/111778) can operate onscreen controls. Concurrent use with a Live microphone remains unverified.

**Call round trip, no setup.** Close any open sheet and keep screen sharing off (the button is disabled while it is on), then:

| Do | Expect |
| --- | --- |
| Start a Live call. In Safari's address bar enter `jarvis-widget://messages-proof` and open it in Jarvis | A sheet over the call: "A Live call is on" |
| Tap **Open Messages** | Messages opens; Jarvis fills in nothing. Send nothing. Say something to Jarvis |
| Return with **◀ Jarvis** at the top of Messages | The same call still on, and one notice: "Back from Messages, same call" |
| Repeat, but tap **End** on the call's Live Activity before returning | One notice: "Unconfirmed: the call changed…" |
| Repeat without a call | "Back from Messages. No Live call was on" |

Switching to Messages by hand tests the call's continuity just as well. The proof adds only that Jarvis opens Messages and reports back to the call that asked.

**Optional chooser diagnostic.** Create a shortcut named exactly `Jarvis Messages Proof` with these actions:

1. **Split Text**: split **Shortcut Input** by **New Lines**.
2. **Choose from List** on the split text, with Select Multiple off.
3. **Stop and Output** with **Chosen Item**.

Open `jarvis-widget://messages-proof/chooser` each time and tap **Choose a fictional Kim in Shortcuts**:

| Do | Expect |
| --- | --- |
| Pick a name | "Your shortcut chose …" |
| Cancel the list | "Cancelled in Shortcuts" |
| Turn Select Multiple on, pick both | "Uncertain: more than one chosen" |
| Rename the shortcut, run, return by hand | No choice is reported (or Shortcuts' own error); reopening the link says no answer yet |
