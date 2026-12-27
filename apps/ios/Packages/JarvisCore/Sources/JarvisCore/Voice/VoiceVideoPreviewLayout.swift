/// Where the floating camera preview is, as a fraction of the room it can move in (0, 0 is top left). A fraction keeps
/// it on the side Dan put it when the keyboard, a rotation or a new size changes that room.
public struct VoiceVideoPreviewPosition: Equatable, Sendable {
    public var x: Double
    public var y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public static let topLeft = VoiceVideoPreviewPosition(x: 0, y: 0)
    public static let topRight = VoiceVideoPreviewPosition(x: 1, y: 0)
    public static let bottomLeft = VoiceVideoPreviewPosition(x: 0, y: 1)
    public static let bottomRight = VoiceVideoPreviewPosition(x: 1, y: 1)
}

/// The preview's size and the bounds it is dragged within: between the top of the stage and the control row (or the
/// typed composer above the keyboard), inside the side margins. It is small, and shrinks only when the room does, down
/// to what its buttons need. It is 3:4 unless the picture it draws whole has a shape of its own, which it then takes at
/// the full width, so there is never an empty strip beside the picture and its buttons fit inside it.
public struct VoiceVideoPreviewLayout: Equatable, Sendable {
    /// Three 44 pt buttons with 12 pt beside them.
    public static let preferredWidth = minimumWidth + 2 * buttonSpace
    /// Three 44 pt buttons lie side by side along the bottom.
    public static let minimumWidth = 132.0
    public static let buttonSpace = 12.0
    /// The 44 pt button above and the 44 pt button below, with a little between.
    public static let minimumHeight = 96.0
    public static let sideMargin = 12.0
    public static let topMargin = 6.0

    /// What is dragged and holds the buttons. It is wider or taller than the picture only when the picture is smaller
    /// than the buttons need.
    public let width: Double
    public let height: Double
    public let pictureWidth: Double
    public let pictureHeight: Double
    /// The room left beside the row of buttons; none once the preview is only as wide as they are.
    public var buttonInset: Double { min(Self.buttonSpace, max(0, (width - Self.minimumWidth) / 2)) }
    private let areaWidth: Double
    private let areaHeight: Double
    private let bottomClearance: Double

    /// `pictureAspect` is width over height.
    public init(areaWidth: Double, areaHeight: Double, bottomClearance: Double, pictureAspect: Double? = nil,
                targetWidth: Double = Self.preferredWidth) {
        self.areaWidth = areaWidth
        self.areaHeight = areaHeight
        self.bottomClearance = bottomClearance
        let roomWidth = max(0, areaWidth - 2 * Self.sideMargin)
        let roomHeight = max(0, areaHeight - bottomClearance - Self.topMargin)
        let fitted = min(targetWidth, roomWidth, roomHeight * 3 / 4)
        let boxWidth = max(fitted, min(Self.minimumWidth, roomWidth))
        let boxHeight = min(boxWidth * 4 / 3, max(roomHeight, Self.minimumHeight))
        if let pictureAspect, pictureAspect > 0 {
            pictureWidth = min(targetWidth, roomWidth, max(roomHeight, Self.minimumHeight) * pictureAspect)
            pictureHeight = pictureWidth / pictureAspect
        } else {
            pictureWidth = boxWidth
            pictureHeight = boxHeight
        }
        width = max(pictureWidth, min(Self.minimumWidth, roomWidth))
        height = max(pictureHeight, min(Self.minimumHeight, boxHeight))
    }

    private var minX: Double { Self.sideMargin + width / 2 }
    private var minY: Double { Self.topMargin + height / 2 }
    private var travelX: Double { max(0, areaWidth - 2 * Self.sideMargin - width) }
    private var travelY: Double { max(0, areaHeight - bottomClearance - Self.topMargin - height) }

    /// Before the first drag it follows the action row through CC changes, centred beneath all three tiles.
    public func belowActions(_ bottom: Double) -> VoiceVideoPreviewPosition {
        position(from: .init(x: 0.5, y: 0), byX: 0, byY: bottom - Self.topMargin)
    }

    /// The preview's centre in the stage.
    public func center(at position: VoiceVideoPreviewPosition) -> (x: Double, y: Double) {
        (minX + travelX * clamp(position.x), minY + travelY * clamp(position.y))
    }

    /// Where a drag of (`byX`, `byY`) points from `start` ends up, held inside the bounds. An axis with no room to move
    /// keeps what it had.
    public func position(
        from start: VoiceVideoPreviewPosition, byX: Double, byY: Double
    ) -> VoiceVideoPreviewPosition {
        VoiceVideoPreviewPosition(
            x: travelX > 0 ? clamp(clamp(start.x) + byX / travelX) : start.x,
            y: travelY > 0 ? clamp(clamp(start.y) + byY / travelY) : start.y
        )
    }

    private func clamp(_ value: Double) -> Double {
        min(max(value, 0), 1)
    }
}
