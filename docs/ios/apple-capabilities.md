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

See the [checked-in target definitions](../../apps/ios/project.yml), [integration contract](integration-contract.md), and [current TestFlight checks](../../PLAN.md#next-steps-and-blockers). Never put team, signing-key or real device identifiers here.

## Shortcuts and Messages handoff

What Apple publicly supports:

- [x-callback-url](https://support.apple.com/guide/shortcuts/use-x-callback-url-apdcd7f20a6f/ios): an app runs a named shortcut and gets `x-success` (with `result`), `x-cancel` or `x-error` (with `errorMessage`). No callback is documented for a missing shortcut.
- [`sms:` links](https://developer.apple.com/library/archive/featuredarticles/iPhoneURLScheme_Reference/SMSLinks/SMSLinks.html) open Messages. They carry no message text and Messages reports nothing back.
- Shortcuts 26 added Messages [Find Conversation and Find Message](https://support.apple.com/en-gu/125148). The proof does not use them, because they read real messages.

The no-send proof ([design](../architecture.md#iphone-messages-handoff-proof)) is **not accepted on device**. Setup, once, in Shortcuts on the iPhone:

1. Create a shortcut named exactly `Jarvis Messages Proof`.
2. Add **Split Text**: split **Shortcut Input** by **New Lines**.
3. Add **Choose from List** on the split text, with Select Multiple off.
4. Add **Stop and Output** with **Chosen Item**.

Test, then return to Jarvis after each step:

| Do | Expect |
| --- | --- |
| Open `jarvis-widget://messages-proof` (in Safari, or with a one-action **Open URLs** shortcut), tap **Choose in Shortcuts**, pick a name | "Chosen: …" over the page you left |
| Tap **Open Messages** | Messages opens with nothing filled in; Jarvis says it cannot see what happens there |
| **Run again**, then cancel the list | "Cancelled in Shortcuts" |
| Turn Select Multiple on, run again, pick both | "Uncertain: more than one chosen" |
| Rename the shortcut, run again | Nothing is confirmed (still "Handed to Shortcuts", or the error Shortcuts reports) |

With a Live call running, the sheet also says whether you are still in the same call conversation.
