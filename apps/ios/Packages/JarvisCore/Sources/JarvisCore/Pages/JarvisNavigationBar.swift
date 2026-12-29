import Foundation

/// One place on the iPhone's bottom bar: a page, or More.
public enum JarvisNavigationSlot: Hashable, Sendable {
    case page(JarvisDestination)
    case more

    /// The page pinned from More in this slot. Home, Chat and More are not pins: they stay on the bar.
    public var pin: JarvisDestination? {
        guard case .page(let destination) = self, destination != .today, destination != .chat else { return nil }
        return destination
    }

    fileprivate var rawValue: String {
        switch self {
        case .page(let destination): destination.rawValue
        case .more: "more"
        }
    }

    fileprivate init?(rawValue: String) {
        if rawValue == "more" {
            self = .more
        } else if let destination = JarvisDestination(rawValue: rawValue) {
            self = .page(destination)
        } else {
            return nil
        }
    }
}

/// Where a held icon, or a page lifted out of More, lands on the bar.
public enum JarvisNavigationDrop: Equatable, Sendable {
    /// A bar icon moves to this slot, or a new page comes in there while a pin is free.
    case place(at: Int)
    /// Both pins are taken: the new page takes this pin's place.
    case replace(JarvisDestination)
}

/// The bar's row as drawn: equal icons, equally spaced and centred in `frame`.
public struct JarvisNavigationRow: Equatable {
    public let frame: CGRect
    public let icon: CGFloat
    public let spacing: CGFloat

    public init(frame: CGRect, icon: CGFloat, spacing: CGFloat) {
        self.frame = frame
        self.icon = icon
        self.spacing = spacing
    }

    /// How far the centre of slot `index` of `count` is from the row's centre.
    public func offset(of index: Int, among count: Int) -> CGFloat {
        (CGFloat(index) - CGFloat(count - 1) / 2) * (icon + spacing)
    }

    fileprivate func nearest(_ x: CGFloat, among count: Int) -> Int {
        let index = Int(((x - frame.midX) / (icon + spacing) + CGFloat(count - 1) / 2).rounded())
        return min(max(0, index), count - 1)
    }

    /// A finger more than half an icon above the row is off the bar.
    fileprivate func takes(_ point: CGPoint) -> Bool { point.y >= frame.minY - icon / 2 }
}

/// The bottom bar's order: Home, Chat, More and up to two pages pinned from More, as Dan left them. Stored as one
/// comma-separated line. A line holding only the pins (the bar before it could be rearranged) reads as Home, Chat,
/// the pins, More.
public struct JarvisNavigationBar: Equatable, Sendable {
    public static let maximumPins = 2
    public private(set) var slots: [JarvisNavigationSlot]

    public init(_ raw: String, pinnable: [JarvisDestination]) {
        var slots: [JarvisNavigationSlot] = []
        var pins = 0
        for value in raw.split(separator: ",") {
            guard let slot = JarvisNavigationSlot(rawValue: String(value)), !slots.contains(slot) else { continue }
            if let pin = slot.pin {
                guard pinnable.contains(pin), pins < Self.maximumPins else { continue }
                pins += 1
            }
            slots.append(slot)
        }
        if !slots.contains(.page(.today)) { slots.insert(.page(.today), at: 0) }
        if !slots.contains(.page(.chat)) {
            slots.insert(.page(.chat), at: (slots.firstIndex(of: .page(.today)) ?? 0) + 1)
        }
        if !slots.contains(.more) { slots.append(.more) }
        self.slots = slots
    }

    public var raw: String { slots.map(\.rawValue).joined(separator: ",") }
    public var pins: [JarvisDestination] { slots.compactMap(\.pin) }
    public var isFull: Bool { pins.count >= Self.maximumPins }

    /// The pages More lists: `order` without the pins, so each page is found in exactly one place, here or in More.
    public func morePages(in order: [JarvisDestination]) -> [JarvisDestination] {
        let pins = self.pins
        return order.filter { !pins.contains($0) }
    }

    public func moving(_ slot: JarvisNavigationSlot, to index: Int) -> JarvisNavigationBar {
        guard let from = slots.firstIndex(of: slot) else { return self }
        var next = self
        next.slots.remove(at: from)
        next.slots.insert(slot, at: min(max(0, index), next.slots.count))
        return next
    }

    /// Only a pin can be removed.
    public func removing(_ destination: JarvisDestination) -> JarvisNavigationBar {
        var next = self
        next.slots.removeAll { $0.pin == destination }
        return next
    }

    /// Pins a page at `index`, before More when none is given. A full bar or a page already on it stays as it is.
    public func pinning(_ destination: JarvisDestination, at index: Int? = nil) -> JarvisNavigationBar {
        let slot = JarvisNavigationSlot.page(destination)
        guard slot.pin != nil, !slots.contains(slot), !isFull else { return self }
        var next = self
        let position = index ?? slots.firstIndex(of: .more) ?? slots.count
        next.slots.insert(slot, at: min(max(0, position), slots.count))
        return next
    }

    /// Gives the pin `old`'s place to `new`.
    public func replacing(_ old: JarvisDestination, with new: JarvisDestination) -> JarvisNavigationBar {
        let slot = JarvisNavigationSlot.page(new)
        guard slot.pin != nil, !slots.contains(slot), let index = slots.firstIndex(where: { $0.pin == old })
        else { return self }
        var next = self
        next.slots[index] = slot
        return next
    }

    /// Where `slot` would land for a finger, or a dragged icon's centre, at `point`. Nil, which changes nothing,
    /// when the hold was cancelled (no point), when the point is above the bar, and when a new page is over nothing
    /// that takes it: on a full bar only a pin does.
    public func drop(_ slot: JarvisNavigationSlot, at point: CGPoint?,
                     in row: JarvisNavigationRow) -> JarvisNavigationDrop? {
        guard let point, row.takes(point) else { return nil }
        if slots.contains(slot) { return .place(at: row.nearest(point.x, among: slots.count)) }
        guard slot.pin != nil else { return nil }
        if !isFull { return .place(at: row.nearest(point.x, among: slots.count + 1)) }
        for (index, candidate) in slots.enumerated() {
            let centre = row.frame.midX + row.offset(of: index, among: slots.count)
            if let pin = candidate.pin, abs(point.x - centre) <= row.icon / 2 { return .replace(pin) }
        }
        return nil
    }

    public func applying(_ drop: JarvisNavigationDrop?, of slot: JarvisNavigationSlot) -> JarvisNavigationBar {
        switch drop {
        case .place(let index)?:
            if slots.contains(slot) { return moving(slot, to: index) }
            return slot.pin.map { pinning($0, at: index) } ?? self
        case .replace(let old)?:
            return slot.pin.map { replacing(old, with: $0) } ?? self
        case nil:
            return self
        }
    }

    /// The row as it would read after `drop`, with nil where a page lifted out of More would come in.
    public func preview(_ drop: JarvisNavigationDrop?, of slot: JarvisNavigationSlot) -> [JarvisNavigationSlot?] {
        guard case .place(let index)? = drop else { return slots }
        if slots.contains(slot) { return moving(slot, to: index).slots }
        var next: [JarvisNavigationSlot?] = slots
        next.insert(nil, at: min(max(0, index), slots.count))
        return next
    }
}
