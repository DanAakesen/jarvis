#if canImport(SwiftUI)
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Semantic SF Symbols used by Jarvis UI. Call sites choose a role; this adapter owns the SF Symbols spelling.
public enum JarvisIconName: String, Sendable, CaseIterable {
    case arrowClockwise = "arrow.clockwise"
    case arrowUpCircleFill = "arrow.up.circle.fill"
    case arrowTriangle2Circlepath = "arrow.triangle.2.circlepath"
    case arrowUpRight = "arrow.up.right"
    case bell
    case bookClosed = "book.closed"
    case calendar
    case checklist
    case checkmark
    case checkmarkCircleFill = "checkmark.circle.fill"
    case checkmarkSquare = "checkmark.square"
    case checkmarkSquareFill = "checkmark.square.fill"
    case chevronDown = "chevron.down"
    case chevronForward = "chevron.forward"
    case chevronLeftForwardslashChevronRight = "chevron.left.forwardslash.chevron.right"
    case chevronRight = "chevron.right"
    case chevronUp = "chevron.up"
    case circle
    case circleFill = "circle.fill"
    case doc
    case docText = "doc.text"
    case dotRadiowavesUpForward = "dot.radiowaves.up.forward"
    case dumbbell
    case dumbbellFill = "dumbbell.fill"
    case ellipsisBubble = "ellipsis.bubble"
    case exclamationmarkArrowCirclepath = "exclamationmark.arrow.circlepath"
    case exclamationmarkTriangle = "exclamationmark.triangle"
    case exclamationmarkTriangleFill = "exclamationmark.triangle.fill"
    case faceID = "faceid"
    case figureWalk = "figure.walk"
    case flag
    case folder
    case hourglass
    case keyboard
    case paperclip
    case star
    case starFill = "star.fill"
    case envelope
    case sparkles
    case magnifyingGlass = "magnifyingglass"
    case minus
    case micFill = "mic.fill"
    case micSlashFill = "mic.slash.fill"
    case number
    case photo
    case photoBadgeExclamationmark = "photo.badge.exclamationmark"
    case pinFill = "pin.fill"
    case pinSlash = "pin.slash"
    case plus
    case recordCircle = "record.circle"
    case rectangleOnRectangle = "rectangle.on.rectangle"
    case square
    case squareGrid2x2 = "square.grid.2x2"
    case wifiSlash = "wifi.slash"
    case waveform
    case waveformBadgePlus = "waveform.badge.plus"
    case xmark
    case xmarkOctagonFill = "xmark.octagon.fill"
    case clock
    case clockArrowCirclepath = "clock.arrow.circlepath"
    case at
    case textBubble = "text.bubble"
    case tray
    case trayFull = "tray.full"
    case videoFill = "video.fill"
    case wrenchAndScrewdriver = "wrench.and.screwdriver"
    case xmarkCircleFill = "xmark.circle.fill"
    case pauseFill = "pause.fill"
    case playFill = "play.fill"
    case pencil
    case arrowUp = "arrow.up"
    case stopFill = "stop.fill"
    case noteText = "note.text"
    case lock
    case sunrise
    case figureRun = "figure.run"
    case forkKnife = "fork.knife"
    case chartLineUptrendXyaxis = "chart.line.uptrend.xyaxis"
    case heart
    case plusCircle = "plus.circle"
    case bookmark
    case location
    case arrowTriangleBranch = "arrow.triangle.branch"

    /// Use when an API explicitly requires an `Image` value instead of a view builder.
    public var image: Image { Image(systemName: rawValue) }

    #if canImport(UIKit)
    public var uiImage: UIImage? { UIImage(systemName: rawValue) }
    #endif
}

public struct JarvisIcon: View {
    private let systemName: String

    public init(_ name: JarvisIconName) {
        systemName = name.rawValue
    }

    /// Escape hatch for a domain symbol selected from runtime data. Static symbols should use `JarvisIconName`.
    public init(systemName: String) {
        self.systemName = systemName
    }

    public var body: some View {
        Image(systemName: systemName)
    }

    #if canImport(UIKit)
    public var uiImage: UIImage? { UIImage(systemName: systemName) }

    public func uiImage(withConfiguration configuration: UIImage.SymbolConfiguration?) -> UIImage? {
        UIImage(systemName: systemName, withConfiguration: configuration)
    }
    #endif
}
#endif
