import Foundation

/// When a Factory copy is read again without Dan asking (#2946). Pulls, Retry, events and answers always read again.
public enum FactoryReadPolicy {
    /// A copy asked for within this long is shown as it is. Events tell about changes while the Factory is open.
    public static let freshFor: TimeInterval = 120

    /// Home accepts a copy asked for this recently when it opens, so it shares the launch warm-up and a Factory visit.
    public static let homeOpeningAge: TimeInterval = 30

    /// Projects read ahead at launch: the ones Home counts.
    public static var warmedProjects: Int { FactoryDeliveryReader.maximumProjects }

    /// The oldest request a visit, a tap or the warm-up accepts.
    public static func visitSince(_ now: Date) -> Date { now.addingTimeInterval(-freshFor) }

    /// When a visit checks once more what it showed from before it: as the oldest copy it accepted stops being fresh.
    /// Nil when there is none: a copy asked for since `enteredAt` holds what changed while away, and one too old on
    /// entry was already read by the visit itself.
    public static func catchUp(keptAt: [Date], enteredAt: Date) -> Date? {
        keptAt.filter { $0 >= visitSince(enteredAt) && $0 < enteredAt }.min()?.addingTimeInterval(freshFor)
    }

    /// A kept copy leaves Dan's feedback out, so it is asked for again unless the report on screen still holds it.
    public static func requirement(
        since: Date, shown: FactoryOverview?
    ) -> JarvisRepository<FactoryOverview>.Requirement {
        { value in value.keepingFeedback(of: shown).withholdsFeedback ? .distantFuture : since }
    }
}
