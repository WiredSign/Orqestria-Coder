# Orqestria name and logo

This policy distinguishes the original project from independent releases.
The [software licence](LICENSING.md) grants no trademark rights. You may
use the name in plain text to identify the original project, give credit,
describe compatibility or explain your changes. Do not imply endorsement.

## Separate artwork permission

The official Orqestria logo, graphic mark, wordmark and their reproductions
as icons or splash artwork are separately licensed artwork. All rights in
that artwork are reserved except for the permissions below and rights
available under applicable law.

* You may keep and display the artwork in your own local or internal
  installation, including a build you compile or modify for yourself.
* You may keep the original files and this notice in source mirrors,
  development forks and their history. You may redistribute an unmodified,
  complete official package with its original branding and notices intact.
* **For an independent release, replace the Orqestria logo and wordmark
  with your own artwork or remove them.** This includes your own compiled
  downloads, source release archives, installers, container images and
  hosted products, even if distributed free of charge. Use a distinct
  product name and keep the plain-text origin notice. Obtain separate
  written permission to use the official artwork in such a release.

These artwork terms do not restrict copying, modification or distribution
of the AGPL-covered code. Agent faces and character illustrations are
outside this logo policy. A logo reproduced alongside a portrait remains
subject to the artwork terms.

## Checklist for independent releases

1. Replace the source artwork in `img/orqestria-logo.png` and
   `img/orqestria-fav.png`. Run `npm run brand` before rebuilding the UI.
2. Check the generated files in `packages/ui/assets/brand/`, the favicon,
   touch icon, tray icons, installer art, mobile icons and splash screens.
   Replace any remaining copies of the mark, including embedded images.
3. Rebuild catalogues and exports that embed the app icon as an avatar.
   Inspect the final package, startup screen and any hosted UI for the mark.
   Keep the [origin and licence notices](LICENSING.md) visible to recipients.
