import ActivityKit
import Foundation
import JarvisCore

struct FactoryTaskActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var state: String
        var activity: String?
        var phase: String? = nil
        var flowStages: [FactoryFlowStage]? = nil
    }

    var taskID: String
    var title: String
    var startedAt: Date?
    var factoryTitle: String
}
