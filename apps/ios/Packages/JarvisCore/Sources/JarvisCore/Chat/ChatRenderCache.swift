/// Keeps work that depends only on a reply's text and look, so a reply that scrolls back into view or is measured
/// again at the same width is not parsed or laid out again (#2858).
@MainActor
public final class ChatRenderCache<Key: Hashable, Value> {
    private let limit: Int
    private var values: [Key: Value] = [:]
    private var order: [Key] = []

    public init(limit: Int = 200) {
        self.limit = limit
    }

    public func value(for key: Key, make: () -> Value) -> Value {
        if let value = values[key] { return value }
        let value = make()
        values[key] = value
        order.append(key)
        if order.count > limit { values[order.removeFirst()] = nil }
        return value
    }
}
