# App icon source

`Zeyluna.icon` is the shared editable source for macOS and iOS. Open it in Apple's
Icon Composer with Xcode 26 or newer. The cream Z ribbon foreground
(`Assets/zeyluna-z.png`, generated from `zeyluna-symbol.svg`) sits centered and
uses the system dark background; the exported plate colour is deep ink `#16283F`
with the blue four-point star `#2E6BFF`.

Brand principle: « Votre infrastructure. Vos modèles. Votre intelligence. »

macOS packaging compiles the source into a Tahoe asset catalog and generates the
legacy ICNS fallback. Expo copies the same source into the iOS project.

The platform exports are:

- `apps/desktop/assets/icon-macos.png`: 1024-pixel macOS pre-Tahoe export,
  including Dock margins for development launches.
- `apps/mobile/assets/icon.png`: opaque 1024-pixel square for the generic/legacy icon,
  with no rounded mask or Dock margins.
- `apps/mobile/assets/adaptive-icon.png`: transparent 1024-pixel Android foreground;
  the mark sits inside the launcher's safe area.
- `apps/mobile/assets/icon-background.png`: opaque Android background in deep ink.
- `apps/mobile/assets/monochrome-icon.png`: matching Android alpha silhouette for
  themed launchers.

Refresh platform exports after changing the source. Android supplies its own mask;
never bake Mac corners, a rim, or an outer shadow into adaptive layers.

Run `pnpm --filter @rakazo/ui-tokens export:brand` to refresh the web and marketing
favicons, install icons, marketing mark, Windows/Linux icons, mobile splash, and
mobile web favicon. These use the same cream foreground with the deep-ink plate,
a rounded mask for small browser marks, and transparent splash padding.

Master vectors: `zeyluna-symbol.svg` (mark alone), `zeyluna-logo.svg` (app icon),
`zeyluna-lockup.svg` (mark, name, and principle).
