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
