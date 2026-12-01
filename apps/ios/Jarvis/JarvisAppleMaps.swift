import CoreLocation
import JarvisCore
import MapKit

@MainActor
final class JarvisAppleMaps {
    func lookup(_ request: AppleMapsRequest) async throws -> (result: AppleMapsResult, status: WorkspaceMapReceipt.Reason?) {
        var origin: AppleMapsOrigin?
        var reason: String?
        var status: WorkspaceMapReceipt.Reason?
        var start: MKMapItem?
        if request.searchOnly != true, let manual = request.origin {
            do {
                let matches = try await search(manual)
                if matches.count == 1, let item = matches.first {
                    start = item
                    let coordinate = item.location.coordinate
                    origin = AppleMapsOrigin(name: item.name ?? manual, latitude: coordinate.latitude, longitude: coordinate.longitude)
                } else {
                    reason = matches.isEmpty ? "Apple Maps could not find the starting address." : "Several starting places matched. Ask for the full starting address."
                }
            } catch {
                try Task.checkCancellation()
                reason = "Apple Maps could not look up the starting address."
            }
        } else if request.searchOnly != true {
            do {
                let fix = try await JarvisPreciseLocation().fix(for: .maps)
                start = MKMapItem(location: CLLocation(latitude: fix.latitude, longitude: fix.longitude), address: nil)
                let displayPoint = AppleMapsRequest.approximate(AppleMapsPoint(latitude: fix.latitude, longitude: fix.longitude))
                origin = AppleMapsOrigin(name: "Current location", latitude: displayPoint.latitude, longitude: displayPoint.longitude, isCurrentLocation: true)
            } catch let failure as JarvisPreciseLocation.Failure {
                reason = failure.message + " You can also give a starting address."
            }
        }

        if !request.canSearchDestination(hasOrigin: start != nil) {
            return (AppleMapsResult(places: [], mode: request.mode ?? "driving", observedAt: Date().ISO8601Format(), reason: reason), .needsOrigin)
        }

        var places: [AppleMapsPlace] = []
        do {
            let matches: [MKMapItem]
            if (request.nearby != nil || request.nearest == true), let center = start?.location {
                matches = try await request.searchBusinesses { radius in
                    try await self.search(request.query, near: center.coordinate, business: true, requiredRadius: radius)
                } measure: { item in
                    (item.name, item.location.distance(from: center))
                }
            } else {
                let results = try await search(request.query, near: start?.location.coordinate)
                matches = Array(results.prefix(3))
            }
            for item in matches {
                try Task.checkCancellation()
                let route: MKRoute?
                if let start {
                    let directions = MKDirections.Request()
                    directions.source = start
                    directions.destination = item
                    directions.transportType = request.mode == "walking" ? .walking : .automobile
                    if let arrivalDate = request.arrivalDate { directions.arrivalDate = arrivalDate }
                    route = try? await MKDirections(request: directions).calculate().routes.first
                } else {
                    route = nil
                }
                try Task.checkCancellation()
                let coordinate = item.location.coordinate
                places.append(AppleMapsPlace(name: item.name ?? request.query, address: item.address?.fullAddress ?? "",
                    city: item.addressRepresentations?.cityName, latitude: coordinate.latitude, longitude: coordinate.longitude,
                    travelSeconds: route?.expectedTravelTime, distanceMeters: route?.distance,
                    straightLineMeters: start.map { item.location.distance(from: $0.location) },
                    path: route.map { sampledPath($0.polyline, fromDevice: request.origin == nil) }))
            }
            if places.isEmpty {
                status = .noMatches
                reason = request.nearby == nil ? "Apple Maps found no matching destination." : "Apple Maps found no matching place within \(AppleMapsRequest.nearbyRadiusMeters / 1000) km."
            } else if start != nil && places.contains(where: { $0.travelSeconds == nil }) {
                status = .partial
                reason = "Apple Maps did not return a route for every destination."
            }
        } catch {
            try Task.checkCancellation()
            status = .unavailable
            reason = "Apple Maps could not search for the destination."
        }
        let result = AppleMapsResult(places: places, mode: request.mode ?? "driving", observedAt: Date().ISO8601Format(),
            origin: origin, arriveBy: request.arriveBy, bufferMinutes: request.bufferMinutes ?? 0, reason: reason,
            nearbyRadiusMeters: request.nearby != nil && status != .unavailable ? AppleMapsRequest.nearbyRadiusMeters : nil,
            nearest: request.nearest == true && !places.isEmpty ? true : nil)
        return (result, status)
    }

    private func search(_ query: String, near coordinate: CLLocationCoordinate2D? = nil,
                        business: Bool = false, requiredRadius: Int? = nil) async throws -> [MKMapItem] {
        let request = MKLocalSearch.Request()
        request.naturalLanguageQuery = query
        request.resultTypes = business ? [.pointOfInterest] : [.address, .pointOfInterest]
        if let coordinate {
            let radius = requiredRadius ?? (business ? 250_000 : AppleMapsRequest.nearbyRadiusMeters)
            let span = Double(radius) * 2
            request.region = MKCoordinateRegion(center: coordinate, latitudinalMeters: span, longitudinalMeters: span)
            if requiredRadius != nil { request.regionPriority = .required }
        }
        do {
            return try await MKLocalSearch(request: request).start().mapItems
        } catch let error as MKError where error.code == .placemarkNotFound {
            return []
        }
    }

    private func sampledPath(_ polyline: MKPolyline, fromDevice: Bool) -> [AppleMapsPoint] {
        let points = polyline.points()
        return AppleMapsRequest.sampleIndices(pointCount: polyline.pointCount).map { index in
            let coordinate = points[index].coordinate
            let point = AppleMapsPoint(latitude: coordinate.latitude, longitude: coordinate.longitude)
            return fromDevice && index == 0 ? AppleMapsRequest.approximate(point) : point
        }
    }
}
