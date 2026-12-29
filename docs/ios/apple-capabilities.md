# Apple capabilities

Portal capability, checked-in entitlement, successful signing and device acceptance are separate.

| Capability | Current evidence |
| --- | --- |
| Push and App Groups | iPhone and Watch targets use the relevant app groups and entitlements. The backend references protected APNs signing configuration; successful readiness or an upload does not prove an alert reached a phone or Watch. |
| Time Sensitive Notifications | The iPhone target lacks `com.apple.developer.usernotifications.time-sensitive`. Add it with the reminder buttons and verify signing, notification permissions and Focus on device. The [server payload](integration-contract.md#reminder-buttons-and-focus) alone cannot establish delivery. |
| HealthKit | iPhone syncs HealthKit. The Watch reads daily steps from local HealthKit when authorised and uses them to refresh its signed-in paired-phone snapshot. The step reader does not write to HealthKit. |
| CarPlay Voice Based Conversation | iOS 26.4+. TestFlight signing verifies the entitlement in both the iPhone app and its provisioning profile. Car audio and template interactions are **not accepted on device**. |
| Maps and Location | Native MapKit keeps its foreground precise-location flow, using When In Use permission or a supplied starting address. Proactive coarse movement updates are off by default and require an explicit in-app switch; the app never requests Always authorization. People can choose Always themselves in iPhone Location Settings to let iOS relaunch Jarvis for significant changes. Portal routing-app capability is separate. Directions from a nearby result is confirmed; nearest-business and departure estimates are **not accepted on device**. |
| Associated Domains, Push to Talk, WeatherKit | Owner-reported portal enablement. Target coverage and service integration need verification before implementation. |
| Apple Reminders (EventKit) | iPhone only. `NSRemindersFullAccessUsageDescription`; access is requested only by **Connect** in Settings. Only the chosen list is read, and only title and completion are written. **Not accepted on device**: permission, shared-list edits, identifier stability after iCloud sync, recurring-item completion and writes while locked. |
| Silent grocery push | `remote-notification` background mode. A `{"aps":{"content-available":1},"groceries":true}` push wakes the linked iPhone; the app registers for it without asking for alert permission and sends that token only with its grocery link. iOS may delay or drop silent pushes (and does not deliver them after a force-quit), so foreground catch-up stays the guarantee. **Not accepted on device**. |

See the [checked-in target definitions](../../apps/ios/project.yml), [integration contract](integration-contract.md), and [current TestFlight checks](../../PLAN.md#next-steps-and-blockers). Never put team, signing-key or real device identifiers here.

## Shortcuts and Messages handoff

What Apple publicly supports:

- [x-callback-url](https://support.apple.com/guide/shortcuts/use-x-callback-url-apdcd7f20a6f/ios): an app runs a named shortcut and gets `x-success` (with `result`), `x-cancel` or `x-error` (with `errorMessage`). No callback is documented for a missing shortcut.
- [`sms:` links](https://developer.apple.com/library/archive/featuredarticles/iPhoneURLScheme_Reference/SMSLinks/SMSLinks.html) open Messages. They carry no message text and Messages reports nothing back.
- Shortcuts 26 added Messages [Find Conversation and Find Message](https://support.apple.com/en-gu/125148). The proof does not use them, because they read real messages.

The no-send proof ([design](../architecture.md#iphone-messages-handoff-proof)) is **not accepted on device**. It runs in the TestFlight build but no screen links to it. The call test needs a build that keeps a Live call running when you leave the app; without that the call ends and the result is "Unconfirmed".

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
