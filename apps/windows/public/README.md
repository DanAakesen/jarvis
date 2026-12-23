# App icons and logo

The Jarvis logo is the filament orb held still at rest. Sizes of 64 px and up are drawn at their own size; do not
recolour it, rotate it or put a ring or frame round it. The `.ico` files are built from the design system's PNGs
(`logo/final2/png`): the tile from the dark app tile, the tray icons from the transparent marks.

- `jarvis.ico`: the orb on its own dark tile, 16 to 256 px, for the native window, taskbar, Start menu and notifications. `npm run package:windows` also uses it as the icon of the packaged `Jarvis.exe`, and `scripts/install-private.ps1` as the icon of `JarvisLauncher.exe`.
- `jarvis-tray-on-dark.ico`, `jarvis-tray-on-light.ico`: the transparent mark for the tray, 16 to 32 px. The app shows the one that reads on the taskbar of the current Windows theme.
- `logo/mark-on-dark-N.png`, `logo/mark-on-light-N.png`: the transparent mark for use inside the app, drawn for N pixels. `src/ui/JarvisLogo.tsx` picks the drawing for a size and the theme.
- `sample-image.svg`: a neutral placeholder picture, not a logo, for image results in preview mode. The four theme icons on the Appearance page are not files: `ThemeIcon` in `src/ui/AppearanceView.tsx` draws the orb at rest in each theme's colour on the dark tile of the app icon.

The live orb in the widget and in voice is drawn by `src/orb`; these files are still images. Electron uses the application ID `com.jarvis.windows`.
