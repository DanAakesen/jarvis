import JarvisCore
import MapKit
import UIKit

/// Render the map on the same device that supplied the ranked places.
@MainActor
func makeSharedMapPreview(_ result: AppleMapsResult) async throws -> Data? {
    guard !result.places.isEmpty else { return nil }
    let coordinates = result.places.map { CLLocationCoordinate2D(latitude: $0.latitude, longitude: $0.longitude) }
    let route = result.places.first?.path?.map { CLLocationCoordinate2D(latitude: $0.latitude, longitude: $0.longitude) } ?? []
    let bounds = (coordinates + route).reduce(MKMapRect.null) { rect, coordinate in
        let point = MKMapPoint(coordinate)
        return rect.union(MKMapRect(x: point.x, y: point.y, width: 1, height: 1))
    }
    let padding = MKMapPointsPerMeterAtLatitude(coordinates[0].latitude) * 500
    let options = MKMapSnapshotter.Options()
    options.mapRect = bounds.insetBy(dx: -max(padding, bounds.width * 0.18), dy: -max(padding, bounds.height * 0.24))
    options.size = CGSize(width: 480, height: 200)
    options.scale = 1
    let snapshot = try await MKMapSnapshotter(options: options).start()
    try Task.checkCancellation()
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let image = UIGraphicsImageRenderer(size: options.size, format: format).image { _ in
        snapshot.image.draw(at: .zero)
        if let first = route.first {
            let path = UIBezierPath()
            path.move(to: snapshot.point(for: first))
            for point in route.dropFirst() { path.addLine(to: snapshot.point(for: point)) }
            UIColor.systemBlue.setStroke()
            path.lineWidth = 3
            path.stroke()
        }
        for (index, coordinate) in coordinates.enumerated() {
            let point = snapshot.point(for: coordinate)
            let circle = UIBezierPath(ovalIn: CGRect(x: point.x - 10, y: point.y - 10, width: 20, height: 20))
            UIColor.systemBlue.setFill()
            circle.fill()
            UIColor.white.setStroke()
            circle.lineWidth = 2
            circle.stroke()
            let number = NSAttributedString(string: String(index + 1), attributes: [
                .font: UIFont.boldSystemFont(ofSize: 12), .foregroundColor: UIColor.white
            ])
            let size = number.size()
            number.draw(at: CGPoint(x: point.x - size.width / 2, y: point.y - size.height / 2))
        }
    }
    return image.jpegData(compressionQuality: 0.78)
}
