# App icon

- `jarvis.ico`: unchanged copy of `apps/web/public/favicon.ico`, containing 16, 32 and 48px orb artwork for the native window, tray and notification icons. `npm run package:windows` also uses it as the icon of the packaged `Jarvis.exe`, and `scripts/install-private.ps1` as the icon of `JarvisLauncher.exe`.
- `jarvis-orb.png`: unchanged copy of `apps/web/public/icon-512.png`, used by the browser and full-view title bar.

The live widget continues to use the shared Canvas orb renderer. These static app icons reuse the existing product artwork. Electron uses the application ID `com.jarvis.windows`.
