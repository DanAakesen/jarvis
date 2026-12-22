import JarvisCore
import SwiftUI

private enum JarvisCalendarDefaultsCopy {
    static let unavailable = "Calendar defaults are not available from this backend yet."
    static let mirrorTitle = "Work calendar address"
    static let mirrorPlaceholder = "name@company.com"
    static let mirrorNote = "Jarvis invites this address to your personal events so your work calendar shows you as busy. It never reads your work calendar or work mail. Changing it applies to events you create or edit from now on; existing events are not touched. Clear it to stop."
    static let privateTitle = "Mirror as private"
    static let privateNote = "New mirrored events show only as busy. Turning this off does not change events already mirrored."
    static let alertsTitle = "Alerts before events"
    static let alertsNote = "Jarvis sends a push notification to this iPhone shortly before an upcoming event. Not email."
}

/// Settings > Jarvis > Calendar. Three saved defaults, edited in place through the shared settings model, so a typed
/// address is kept on a failed save and nothing is written until it is confirmed.
struct JarvisSettingsCalendarRows: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    var body: some View {
        if model.value("calendar.workMirrorEmail") == nil {
            Text(JarvisCalendarDefaultsCopy.unavailable)
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .jarvisPadding(.large)
        } else {
            fields.text(
                JarvisCalendarDefaultsCopy.mirrorTitle, path: "calendar.workMirrorEmail", limit: 254,
                placeholder: JarvisCalendarDefaultsCopy.mirrorPlaceholder, divider: false
            )
            Text(JarvisCalendarDefaultsCopy.mirrorNote)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.bottom, .small)
            fields.toggle(
                JarvisCalendarDefaultsCopy.privateTitle, note: JarvisCalendarDefaultsCopy.privateNote,
                path: "calendar.workMirrorPrivate"
            )
            fields.toggle(
                JarvisCalendarDefaultsCopy.alertsTitle, note: JarvisCalendarDefaultsCopy.alertsNote,
                path: "calendar.eventAlerts"
            )
        }
    }
}
