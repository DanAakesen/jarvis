import Foundation

public enum WatchHealthHistory {
    public static func items(from result: JarvisHealthQueryResult) throws -> [[String: JSONValue]] {
        guard result.status == "available" || (result.status == "empty" && result.items.isEmpty) else {
            throw WatchFailure.healthUnavailable
        }
        return result.items
    }
}
