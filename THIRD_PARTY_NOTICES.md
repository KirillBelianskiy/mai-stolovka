# Third-party notices

The [project notice](LICENSE) applies only to original MAI Food work.
This index identifies selected materials and where to find their terms.

## Fonts and icons

| Material | License and source |
| --- | --- |
| IBM Plex Mono | SIL Open Font License 1.1 · [Mini App](apps/telegram-mini-app/public/fonts/ibmplexmono-OFL.txt) · [Kitchen](apps/kitchen-app/public/fonts/ibmplexmono-OFL.txt) |
| Manrope | SIL Open Font License 1.1 · [Mini App](apps/telegram-mini-app/public/fonts/manrope-OFL.txt) · [Kitchen](apps/kitchen-app/public/fonts/manrope-OFL.txt) |
| Lucide React | [Lucide and Feather icon license notices](https://lucide.dev/license) |

## Media and branding

See the [demo photo credits](apps/telegram-mini-app/public/design/dishes/README.md)
for the origins of the sample menu images. Check permission for images, logos,
screenshots and presentation materials separately before reusing them.
The project makes no claim to third-party names or marks.

## Software

The [npm lockfile](package-lock.json) records frontend versions and license identifiers.
The dependency tree includes Lightning CSS (MPL-2.0), platform-specific libvips
packages (LGPL-3.0-or-later) and caniuse-lite (CC-BY-4.0). A lockfile records build
and optional dependencies as well as runtime dependencies.

Each [Python service](services) has its own uv.lock. Container base images and
the [Caddy build](infra/caddy/Dockerfile) include additional software.
For redistribution, check the exact components in the artifact, retain applicable
notices and follow each component's license. This index is not a complete inventory.
