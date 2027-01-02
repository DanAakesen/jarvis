import Foundation

public enum JarvisTodayLocalizationKey: String, CaseIterable, Sendable {
    case nextUp = "today.nextUp"
    case inTime = "today.inTime"
    case nowUntil = "today.nowUntil"
    case nothingNext = "today.nothingNext"
    case moreItems = "today.moreItems"
    case openTasks = "today.openTasks"
    case openTask = "today.openTask"
    case highPriority = "today.highPriority"
    case upcoming = "today.upcoming"
    case calendarEvent = "today.calendarEvent"
    case tomorrow = "today.tomorrow"
    case overdue = "today.overdue"
    case tabToday = "today.tab.today"
    case tabDue = "today.tab.due"
    case pinnedNotes = "today.pinnedNotes"
    case agendaAndTasks = "today.agendaAndTasks"
    case add = "today.add"
    case newTask = "today.newTask"
    case newNote = "today.newNote"
    case showLess = "today.showLess"
    case showMore = "today.showMore"
    case nothingPlanned = "today.nothingPlanned"
    case nothingToday = "today.nothingToday"
    case calendarUnavailable = "today.calendarUnavailable"
    case tasksUnavailable = "today.tasksUnavailable"
    case markDone = "today.markDone"
    case workouts = "today.workouts"
    case activeTime = "today.activeTime"
    case activityUnavailable = "today.activityUnavailable"
    case activityPartial = "today.activityPartial"
    case activityStale = "today.activityStale"
    case activeKcal = "today.activeKcal"
    case workoutsByType = "today.workoutsByType"
    case workoutsEmpty = "today.workoutsEmpty"
    case workoutsUnavailable = "today.workoutsUnavailable"
    case steps = "today.steps"
    case stepsToday = "today.stepsToday"
    case dailySteps = "today.dailySteps"
    case stepsUnavailable = "today.stepsUnavailable"
    case stepsSoFar = "today.stepsSoFar"
    case stepsSuffix = "today.stepsSuffix"
    case goal = "today.goal"
    case period = "today.period"
    case rangeToday = "today.range.today"
    case rangeWeek = "today.range.week"
    case rangeFortnight = "today.range.fortnight"
    case rangeMonth = "today.range.month"
    case dateTo = "today.dateTo"
    case sessionChest = "today.session.chest"
    case sessionBack = "today.session.back"
    case sessionArms = "today.session.arms"
    case sessionLegs = "today.session.legs"
    case sessionCardio = "today.session.cardio"
    case shortChest = "today.short.chest"
    case shortBack = "today.short.back"
    case shortArms = "today.short.arms"
    case shortLegs = "today.short.legs"
    case shortCardio = "today.short.cardio"
    case sessionStrength = "today.session.strength"
    case sessionOther = "today.session.other"
    case shortStrength = "today.short.strength"
    case shortOther = "today.short.other"
    case quickActions = "today.quickActions"
    case logWorkout = "today.logWorkout"
    case logLift = "today.logLift"
    case agoToday = "today.ago.today"
    case agoYesterday = "today.ago.yesterday"
    case agoDays = "today.ago.days"
    case noWorkoutYet = "today.noWorkoutYet"
    case noLiftYet = "today.noLiftYet"
    case ofGoal = "today.ofGoal"
    case sessionTypeGroup = "today.sessionType"
    case quickLift = "today.quickLift"
    case exercise = "today.exercise"
    case reps = "today.reps"
    case sets = "today.sets"
    case save = "today.save"
    case close = "today.close"
    case saving = "today.saving"
    case savedToVault = "today.savedToVault"
    case gymLog = "today.gymLog"
    case saveFailed = "today.saveFailed"
    case saveUnavailable = "today.saveUnavailable"
    case saveOutcomeUnknown = "today.saveOutcomeUnknown"
    case liftBenchPress = "today.lift.benchPress"
    case liftSquat = "today.lift.squat"
    case liftDeadlift = "today.lift.deadlift"
    case liftOverheadPress = "today.lift.overheadPress"
    case liftBarbellRow = "today.lift.barbellRow"
    case liftPullUp = "today.lift.pullUp"
    case liftType = "today.liftType"
    case liftName = "today.liftName"
    case liftNameHint = "today.liftNameHint"
    case logDate = "today.logDate"
    case setDate = "today.setDate"
    case clearDate = "today.clearDate"
    case dateRequired = "today.dateRequired"
    case loading = "today.loading"
    case empty = "today.empty"
    case loadFailed = "today.loadFailed"
    case offline = "today.offline"
    case retry = "today.retry"
    case backToToday = "today.backToToday"
    case page = "today.page"
    case panelToday = "today.panel.today"
    case panelTasks = "today.panel.tasks"
    case eventsOne = "today.events.one"
    case eventsMany = "today.events.many"
    case allDay = "today.allDay"
    case vitalSleep = "today.vital.sleep"
    case activityTitle = "today.activity.title"
    case burnedSoFar = "today.activity.burnedSoFar"
    case restingBurn = "today.activity.resting"
    case activeBurnSoFar = "today.activity.active"
    case kcalLeft = "today.activity.kcalLeft"
    case kcalOver = "today.activity.kcalOver"
    case restingTarget = "today.activity.restingTarget"
    case activeBurnRow = "today.activity.activeBurn"
    case deficitGoal = "today.activity.deficitGoal"
    case calorieBudget = "today.activity.budget"
    case calorieEaten = "today.activity.eaten"
    case protein = "today.activity.protein"
    case goalReached = "today.activity.goalReached"
    case amountLeft = "today.activity.amountLeft"
    case amountOfGoal = "today.activity.amountOfGoal"
    case sleepShort = "today.activity.sleepShort"
    case noGoal = "today.activity.noGoal"
    case goalUnavailable = "today.activity.goalUnavailable"
    case noSleepGoal = "today.activity.noSleepGoal"
    case lastNight = "today.activity.lastNight"
    case notRecorded = "today.activity.notRecorded"
    case includedInActive = "today.activity.includedInActive"
    case viewWorkout = "today.activity.viewWorkout"
    case noWorkoutToday = "today.activity.noWorkoutToday"
    case notAvailable = "today.notAvailable"
    case couldNotLoadNamed = "today.couldNotLoadNamed"
    case noOpenTasksMessage = "today.noOpenTasks.message"
    case allTasks = "today.tasks.all"
    case tasksUnlisted = "today.tasks.unlisted"
    case tasksNoneOpen = "today.tasks.scope.noneOpen"
    case tasksNoneListed = "today.tasks.scope.noneListed"
    case tasksAtLeast = "today.tasks.atLeast"
    case calendarFailed = "today.calendarFailed"
    case tasksFailed = "today.tasksFailed"
    case openCalendar = "today.openCalendar"
    case tileOffline = "today.tileOffline"
    case panelBriefing = "today.briefing.panel"
    case briefingEmpty = "today.briefing.empty"
    case briefingEmptyMessage = "today.briefing.empty.message"
    case briefingCaughtUp = "today.briefing.caughtUp"
    case briefingCaughtUpMessage = "today.briefing.caughtUp.message"
    case briefingUnconfirmed = "today.briefing.unconfirmed"
    case briefingUnconfirmedMessage = "today.briefing.unconfirmed.message"
    case briefingWait = "today.briefing.wait"
    case briefingUnavailable = "today.briefing.unavailable"
    case briefingUnavailableMessage = "today.briefing.unavailable.message"
    case briefingOldServer = "today.briefing.oldServer"
    case briefingOldServerMessage = "today.briefing.oldServer.message"
    case briefingOffline = "today.briefing.offline"
    case briefingOfflineMessage = "today.briefing.offline.message"
    case briefingReadFailed = "today.briefing.readFailed"
    case briefingReadFailedMessage = "today.briefing.readFailed.message"
    case briefingStaleOffline = "today.briefing.staleOffline"
    case briefingStaleError = "today.briefing.staleError"
    case briefingPosition = "today.briefing.position"
    case briefingContinueChat = "today.briefing.continueChat"
    case briefingMarkSeen = "today.briefing.seen.mark"
    case briefingMarkingSeen = "today.briefing.seen.saving"
    case briefingSeen = "today.briefing.seen.done"
    case briefingSeenRetry = "today.briefing.seen.retry"
    case briefingNoticeChanged = "today.briefing.notice.changed"
    case briefingNoticeSaveFailed = "today.briefing.notice.saveFailed"
    case briefingNoticeBusy = "today.briefing.notice.busy"
    case briefingNoticeLatest = "today.briefing.notice.latest"
    case briefingNoticeGone = "today.briefing.notice.gone"
    case gotIt = "today.gotIt"
    case editHome = "today.edit"
    case editHomeHint = "today.edit.hint"
    case arrangeHome = "today.arrange.title"
    case sectionActivity = "today.section.activity"
    case sectionBriefing = "today.section.briefing"
    case sectionDelivery = "today.section.delivery"
    case deliveryOneDecision = "today.delivery.decisions.one"
    case deliveryDecisions = "today.delivery.decisions.many"
    case deliveryTests = "today.delivery.tests"
    case deliveryDecide = "today.delivery.decide"
    case deliveryReady = "today.delivery.ready"
    case deliveryChecksFailed = "today.delivery.checksFailed"
    case deliveryQuiet = "today.delivery.quiet"
    case deliveryLoadFailed = "today.delivery.loadFailed"
    case deliveryOpenFactory = "today.delivery.openFactory"
    case deliveryOpenHint = "today.delivery.openHint"
    case deliveryUpdating = "today.delivery.updating"
    case deliveryScope = "today.delivery.scope"
    case deliveryQuietScoped = "today.delivery.quietScoped"
    case deliveryAllProjects = "today.delivery.allProjects"
}

public enum JarvisTodayLocalization {
    public static func string(_ key: JarvisTodayLocalizationKey, language: JarvisAppLanguage = .default) -> String {
        guard let url = Bundle.module.url(forResource: language.rawValue, withExtension: "lproj"),
              let bundle = Bundle(url: url) else {
            return key.rawValue
        }
        return bundle.localizedString(forKey: key.rawValue, value: key.rawValue, table: "JarvisToday")
    }

    /// For the keys whose value carries one integer placeholder (`%ld`).
    public static func string(
        _ key: JarvisTodayLocalizationKey,
        count: Int,
        language: JarvisAppLanguage = .default
    ) -> String {
        String(format: string(key, language: language), locale: language.locale, count)
    }

    /// For the keys whose value carries one string placeholder (`%@`).
    public static func string(
        _ key: JarvisTodayLocalizationKey,
        text: String,
        language: JarvisAppLanguage = .default
    ) -> String {
        string(key, language: language).replacingOccurrences(of: "%@", with: text)
    }

    /// For the keys whose value carries two string placeholders (`%@`).
    public static func string(
        _ key: JarvisTodayLocalizationKey,
        _ first: String,
        _ second: String,
        language: JarvisAppLanguage = .default
    ) -> String {
        var result = string(key, language: language)
        for value in [first, second] {
            guard let range = result.range(of: "%@") else { break }
            result.replaceSubrange(range, with: value)
        }
        return result
    }
}

extension JarvisTodayLocalization {
    /// A short duration for a large number: "45m", "2h 5m" in English, "2t 5m" in Danish.
    public static func durationText(minutes: Int, language: JarvisAppLanguage) -> String {
        let total = max(0, minutes)
        let hourUnit = "h"
        guard total >= 60 else { return "\(total)m" }
        let remainder = total % 60
        return remainder == 0 ? "\(total / 60)\(hourUnit)" : "\(total / 60)\(hourUnit) \(remainder)m"
    }
}
