import Foundation

/// Where a picker wheel opens (#2455): on the middle entry of its list, whatever page is current, so the thumb meets
/// the same title every time and can reach either end with the same travel. With an even count it is the upper of the
/// two middle entries; a disabled middle entry gives way to the nearest enabled one, the earlier one first.
public enum JarvisWheelStart {
    public static func middle<Item>(of items: [Item], isEnabled: (Item) -> Bool) -> Item? {
        guard !items.isEmpty else { return nil }
        let centre = (items.count - 1) / 2
        for distance in 0..<items.count {
            for index in [centre - distance, centre + distance] where items.indices.contains(index) {
                if isEnabled(items[index]) { return items[index] }
            }
        }
        return nil
    }

    /// Where the wheel stays when its list changes: on `item` while it is still listed, else on the entry that moves
    /// into its place, the next enabled one after it in `order` or, with none, the nearest before it.
    public static func keeping<Item: Equatable>(
        _ item: Item, in items: [Item], of order: [Item], isEnabled: (Item) -> Bool
    ) -> Item? {
        if items.contains(item) { return item }
        guard let index = order.firstIndex(of: item) else { return middle(of: items, isEnabled: isEnabled) }
        func takes(_ candidate: Item) -> Bool { items.contains(candidate) && isEnabled(candidate) }
        return order[index...].first(where: takes) ?? order[..<index].last(where: takes)
    }
}
