import Foundation

/// Platform-independent design vocabulary. UI adapters map these semantic values to native controls.
public struct JarvisThemeSpec: Sendable, Equatable {
    public struct Spacing: Sendable, Equatable {
        public let xSmall: Double
        public let xxSmall: Double
        public let compact: Double
        public let small: Double
        public let medium: Double
        public let large: Double
        public let xLarge: Double
        public let xxLarge: Double
        public let xxxLarge: Double
        public let listRowVertical: Double
        public let watchCardInset: Double

        public init(xSmall: Double, xxSmall: Double = 2, compact: Double = 6, small: Double, medium: Double, large: Double, xLarge: Double, xxLarge: Double, xxxLarge: Double, listRowVertical: Double = 10, watchCardInset: Double = 9) {
            self.xSmall = xSmall; self.small = small; self.medium = medium; self.large = large
            self.xxSmall = xxSmall; self.compact = compact
            self.xLarge = xLarge; self.xxLarge = xxLarge; self.xxxLarge = xxxLarge
            self.listRowVertical = listRowVertical
            self.watchCardInset = watchCardInset
        }
    }

    public struct Radius: Sendable, Equatable {
        public let tiny: Double
        public let control: Double
        public let card: Double
        public let surface: Double
        public let pill: Double

        public init(tiny: Double = 4, control: Double, card: Double, surface: Double, pill: Double) {
            self.tiny = tiny; self.control = control; self.card = card; self.surface = surface; self.pill = pill
        }
    }

    public struct Size: Sendable, Equatable {
        public let touchTarget: Double
        public let icon: Double
        public let statMinimumWidth: Double
        public let skeletonLineHeight: Double
        public let skeletonHeroHeight: Double
        public let compactChartHeight: Double

        public init(touchTarget: Double, icon: Double, statMinimumWidth: Double = 72,
                    skeletonLineHeight: Double = 18, skeletonHeroHeight: Double = 156, compactChartHeight: Double = 96) {
            self.touchTarget = touchTarget; self.icon = icon; self.statMinimumWidth = statMinimumWidth
            self.skeletonLineHeight = skeletonLineHeight; self.skeletonHeroHeight = skeletonHeroHeight
            self.compactChartHeight = compactChartHeight
        }
    }

    public struct Typography: Sendable, Equatable {
        public let caption: Double
        public let small: Double
        public let body: Double
        public let subsection: Double
        public let lead: Double
        public let subheading: Double
        public let title: Double

        public init(caption: Double, small: Double, body: Double, subsection: Double, lead: Double, subheading: Double, title: Double) {
            self.caption = caption; self.small = small; self.body = body; self.subsection = subsection
            self.lead = lead; self.subheading = subheading; self.title = title
        }
    }

    public struct Motion: Sendable, Equatable {
        public let short: Double
        public let standard: Double
        public let long: Double

        public init(short: Double, standard: Double, long: Double) {
            self.short = short; self.standard = standard; self.long = long
        }
    }

    public struct RGB: Sendable, Equatable {
        public let red: Double
        public let green: Double
        public let blue: Double

        public init(red: Double, green: Double, blue: Double) {
            self.red = Self.clamp(red)
            self.green = Self.clamp(green)
            self.blue = Self.clamp(blue)
        }

        private static func clamp(_ value: Double) -> Double {
            min(1, max(0, value.isFinite ? value : 0))
        }
    }

    public struct Colors: Sendable, Equatable {
        public let pageDark: RGB
        public let pageLight: RGB
        public let primaryAccentDark: RGB
        public let secondaryAccentDark: RGB
        public let textDark: RGB
        public let textLight: RGB

        public init(pageDark: RGB, pageLight: RGB, primaryAccentDark: RGB, secondaryAccentDark: RGB, textDark: RGB, textLight: RGB) {
            self.pageDark = pageDark; self.pageLight = pageLight
            self.primaryAccentDark = primaryAccentDark; self.secondaryAccentDark = secondaryAccentDark
            self.textDark = textDark; self.textLight = textLight
        }
    }

    public struct Material: Sendable, Equatable {
        public let darkFillOpacity: Double
        public let lightFillOpacity: Double
        public let darkSolidFallback: RGB
        public let lightSolidFallback: RGB
        public let watchSolidFallback: RGB

        public init(darkFillOpacity: Double, lightFillOpacity: Double, darkSolidFallback: RGB, lightSolidFallback: RGB,
                    watchSolidFallback: RGB = .init(red: 0.10, green: 0.10, blue: 0.10)) {
            self.darkFillOpacity = darkFillOpacity; self.lightFillOpacity = lightFillOpacity
            self.darkSolidFallback = darkSolidFallback; self.lightSolidFallback = lightSolidFallback
            self.watchSolidFallback = watchSolidFallback
        }
    }

    public let spacing: Spacing
    public let radius: Radius
    public let size: Size
    public let typography: Typography
    public let motion: Motion
    public let material: Material
    public let colors: Colors

    /// The approved design's values (`JarvisDesignTokens`, from `.agents/skills/jarvis-design`): the 4-point
    /// spacing scale, radii 3, 6, 10 and 12, 16-point icons, the 120, 200 and 420 ms durations and the Orange page,
    /// ink and accents. The type sizes are the design's ramp from micro (11) to the headline figure (32).
    public static let baseline = JarvisThemeSpec(
        spacing: Spacing(xSmall: 4, xxSmall: 2, compact: 6, small: 8, medium: 12, large: 16, xLarge: 24, xxLarge: 32, xxxLarge: 48, listRowVertical: 10),
        radius: Radius(tiny: 3, control: 6, card: 10, surface: 12, pill: 999),
        size: Size(touchTarget: 44, icon: 16, statMinimumWidth: 72, skeletonLineHeight: 16, skeletonHeroHeight: 156, compactChartHeight: 96),
        typography: Typography(caption: 12, small: 13, body: 14, subsection: 15, lead: 18, subheading: 24, title: 32),
        motion: Motion(short: 0.12, standard: 0.2, long: 0.42),
        material: Material(
            darkFillOpacity: 0.36, lightFillOpacity: 0.44,
            darkSolidFallback: RGB(red: 0x1D / 255.0, green: 0x1B / 255.0, blue: 0x19 / 255.0),
            lightSolidFallback: RGB(red: 1, green: 1, blue: 1)
        ),
        colors: Colors(
            pageDark: RGB(red: 0x14 / 255.0, green: 0x12 / 255.0, blue: 0x11 / 255.0),
            pageLight: RGB(red: 0xF7 / 255.0, green: 0xF5 / 255.0, blue: 0xF4 / 255.0),
            primaryAccentDark: RGB(red: 1, green: 0xB4 / 255.0, blue: 0x5C / 255.0),
            secondaryAccentDark: RGB(red: 0x5F / 255.0, green: 0x9F / 255.0, blue: 0xF9 / 255.0),
            textDark: RGB(red: 0xF4 / 255.0, green: 0xF1 / 255.0, blue: 0xEF / 255.0),
            textLight: RGB(red: 0x1D / 255.0, green: 0x1A / 255.0, blue: 0x17 / 255.0)
        )
    )

    public init(spacing: Spacing, radius: Radius, size: Size, typography: Typography, motion: Motion, material: Material, colors: Colors) {
        self.spacing = spacing
        self.radius = radius
        self.size = size
        self.typography = typography
        self.motion = motion
        self.material = material
        self.colors = colors
    }
}

/// Row height and padding. Cosy (0.9) is the design's default step between compact and standard.
public enum JarvisThemeDensity: String, Codable, Sendable, Equatable {
    case compact
    case cosy
    case standard
    case spacious

    public var scale: Double {
        switch self {
        case .compact: 0.8
        case .cosy: 0.9
        case .standard: 1
        case .spacious: 1.15
        }
    }
}

/// User-selected global layout profile. Radius is the Corners setting, 0...48: 24 keeps every radius as drawn,
/// smaller values scale them all down and larger ones up (48 doubles them); nil preserves the spec.
public struct JarvisThemeProfile: Codable, Sendable, Equatable {
    public let density: JarvisThemeDensity
    public let radius: Double?
    public let motionScale: Double

    public init(density: JarvisThemeDensity = .standard, radius: Double? = nil, motionScale: Double = 1) {
        self.density = density
        self.radius = radius.map { min(JarvisDesignTokens.Radius.maximumSetting, max(0, $0.isFinite ? $0 : 0)) }
        self.motionScale = min(2, max(0, motionScale.isFinite ? motionScale : 1))
    }

    private enum CodingKeys: String, CodingKey { case density, radius, motionScale }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(density: try values.decodeIfPresent(JarvisThemeDensity.self, forKey: .density) ?? .standard,
                  radius: try values.decodeIfPresent(Double.self, forKey: .radius),
                  motionScale: try values.decodeIfPresent(Double.self, forKey: .motionScale) ?? 1)
    }
}

/// Shared iOS, widget and Watch storage for the owner's native appearance profile.
public enum JarvisSharedThemeProfile {
    public static let appGroupIdentifier = "group.com.danaakesen.jarvis"
    public static let storageKey = "jarvis.themeProfile"

    public static func save(_ profile: JarvisThemeProfile) {
        guard let data = try? JSONEncoder().encode(profile) else { return }
        UserDefaults(suiteName: appGroupIdentifier)?.set(data, forKey: storageKey)
    }

    public static func load() -> JarvisThemeProfile {
        guard let data = UserDefaults(suiteName: appGroupIdentifier)?.data(forKey: storageKey),
              let profile = try? JSONDecoder().decode(JarvisThemeProfile.self, from: data) else {
            return JarvisThemeProfile()
        }
        return profile
    }

    public static func clear() {
        UserDefaults(suiteName: appGroupIdentifier)?.removeObject(forKey: storageKey)
    }
}

public struct JarvisResolvedTheme: Sendable, Equatable {
    public struct Motion: Sendable, Equatable {
        public let short: Double
        public let standard: Double
        public let long: Double
        public let scale: Double

        public init(short: Double, standard: Double, long: Double, scale: Double) {
            self.short = short; self.standard = standard; self.long = long; self.scale = scale
        }
    }

    public let spacing: JarvisThemeSpec.Spacing
    public let radius: JarvisThemeSpec.Radius
    public let size: JarvisThemeSpec.Size
    public let typography: JarvisThemeSpec.Typography
    public let motion: Motion
    public let material: JarvisThemeSpec.Material
    public let colors: JarvisThemeSpec.Colors

    public init(spec: JarvisThemeSpec = .baseline, profile: JarvisThemeProfile = .init()) {
        let density = profile.density.scale
        spacing = .init(
            xSmall: spec.spacing.xSmall * density, xxSmall: spec.spacing.xxSmall * density,
            compact: spec.spacing.compact * density, small: spec.spacing.small * density,
            medium: spec.spacing.medium * density, large: spec.spacing.large * density,
            xLarge: spec.spacing.xLarge * density, xxLarge: spec.spacing.xxLarge * density,
            xxxLarge: spec.spacing.xxxLarge * density, listRowVertical: spec.spacing.listRowVertical * density,
            watchCardInset: spec.spacing.watchCardInset * density
        )
        if let radius = profile.radius {
            let radiusScale = radius / JarvisDesignTokens.Radius.referenceSetting
            self.radius = .init(tiny: spec.radius.tiny * radiusScale,
                                control: spec.radius.control * radiusScale,
                                card: spec.radius.card * radiusScale,
                                surface: spec.radius.surface * radiusScale, pill: spec.radius.pill)
        } else {
            self.radius = spec.radius
        }
        size = .init(touchTarget: max(44, spec.size.touchTarget), icon: spec.size.icon,
                     statMinimumWidth: spec.size.statMinimumWidth, skeletonLineHeight: spec.size.skeletonLineHeight,
                     skeletonHeroHeight: spec.size.skeletonHeroHeight, compactChartHeight: spec.size.compactChartHeight)
        typography = spec.typography
        let motion = profile.motionScale
        let factor = JarvisDesignTokens.Motion.durationFactor(scale: motion)
        self.motion = .init(short: spec.motion.short * factor, standard: spec.motion.standard * factor,
                            long: spec.motion.long * factor, scale: motion)
        material = spec.material
        colors = spec.colors
    }
}
