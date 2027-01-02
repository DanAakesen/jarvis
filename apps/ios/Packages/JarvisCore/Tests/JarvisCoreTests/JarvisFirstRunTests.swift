import XCTest
@testable import JarvisCore

final class JarvisFirstRunTests: XCTestCase {
    private func makeDefaults() -> UserDefaults {
        UserDefaults(suiteName: "JarvisFirstRunTests.\(UUID())")!
    }

    func testOnlyAnUndecidedPermissionIsAsked() {
        typealias Plan = JarvisFirstRunPlan
        XCTAssertEqual(Plan.nextStep(notifications: .undecided, notificationsSkipped: false), .notifications)
        XCTAssertNil(Plan.nextStep(notifications: .allowed, notificationsSkipped: false), "already decided: never asked again")
        XCTAssertNil(Plan.nextStep(notifications: .denied, notificationsSkipped: false))
        XCTAssertNil(Plan.nextStep(notifications: .undecided, notificationsSkipped: true), "a skipped step stays skipped")
    }

    func testSkippingIsRememberedAndAnInterruptedRunResumes() {
        let defaults = makeDefaults()
        let first = JarvisFirstRunProgress(defaults: defaults)
        XCTAssertEqual(first.nextStep(notifications: .undecided), .notifications)

        // The app is closed on the step without a choice: a new launch shows the same step.
        XCTAssertEqual(JarvisFirstRunProgress(defaults: defaults).nextStep(notifications: .undecided), .notifications)

        first.skipNotifications()
        XCTAssertNil(JarvisFirstRunProgress(defaults: defaults).nextStep(notifications: .undecided))
        XCTAssertNil(JarvisFirstRunProgress(defaults: makeDefaults()).nextStep(notifications: .allowed))
    }
}

final class JarvisForegroundNotificationTests: XCTestCase {
    private func presentation(
        _ category: String,
        startedByJarvis: Bool = false,
        chatIsOpen: Bool = false,
        hostAvailable: Bool = true,
        preferences: JarvisInAppNoticePreferences
    ) -> JarvisForegroundPresentation {
        JarvisForegroundNotificationPolicy.presentation(
            category: category, startedByJarvis: startedByJarvis, chatIsOpen: chatIsOpen,
            toastHostAvailable: hostAvailable, preferences: preferences
        )
    }

    func testEachKindIsShownWhereNothingElseShowsIt() {
        let preferences = JarvisInAppNoticePreferences(defaults: UserDefaults(suiteName: "JarvisForegroundTests.\(UUID())")!)
        XCTAssertEqual(presentation("jarvis.approval", preferences: preferences), .none)
        XCTAssertEqual(presentation("jarvis.approval.private", preferences: preferences), .none)
        XCTAssertEqual(presentation("jarvis.proactive", preferences: preferences), .toast)
        XCTAssertEqual(presentation("jarvis.reminder", preferences: preferences), .toast)
        XCTAssertEqual(presentation("jarvis.proactive", hostAvailable: false, preferences: preferences), .system)
        XCTAssertEqual(presentation("jarvis.reply", preferences: preferences), .none, "an answer to the owner's own message")
        XCTAssertEqual(presentation("jarvis.reply", startedByJarvis: true, preferences: preferences), .toast)
        XCTAssertEqual(presentation("jarvis.reply", startedByJarvis: true, chatIsOpen: true, preferences: preferences), .none)
        XCTAssertEqual(presentation("something.else", preferences: preferences), .system)
    }

    func testTheSwitchTurnsAToastOffButNeverTheApprovalScreen() {
        let defaults = UserDefaults(suiteName: "JarvisForegroundTests.\(UUID())")!
        let preferences = JarvisInAppNoticePreferences(defaults: defaults)
        preferences.setEnabled(false, for: .reminder)
        preferences.setEnabled(false, for: .needsYou)
        XCTAssertEqual(presentation("jarvis.proactive", preferences: preferences), .none)
        XCTAssertEqual(presentation("jarvis.proactive", hostAvailable: false, preferences: preferences), .none)
        XCTAssertTrue(preferences.isEnabled(.reply))
        XCTAssertTrue(preferences.isEnabled(.needsYou), "a kind that wants an answer has no switch")
    }
}
