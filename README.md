# Temps Plugins

The plugin catalogue for [Temps](https://temps.sh), and the source of the
plugins the Temps team maintains.

A plugin runs on Temps as an ordinary service, from a container image. Temps
never runs plugin code itself: it connects to the plugin's service, and the
plugin reaches Temps only through the permissions an administrator granted.
This needs a Temps release in which plugins run as services (after
`v0.1.0-beta.65`).

## Add a plugin to Temps

From the catalogue: open **Settings > Plugins** in the console and choose
**Add** on a listed plugin. Temps deploys the image the listing names.

From an image, listed or not:

```sh
temps plugin add --image ghcr.io/your-org/your-plugin@sha256:<digest>
```

A plugin starts with no permissions. An administrator grants what it asks for,
and approves each new build before it runs as the plugin.

## Write and publish a plugin

```sh
bunx --bun @temps-sdk/cli plugin init my-plugin --name my-plugin          # TypeScript
bunx --bun @temps-sdk/cli plugin init my-plugin --name my-plugin --rust   # Rust
```

The project comes with a `Dockerfile` and a workflow that publishes its image.
Push a version tag, and the workflow prints the `temps plugin add --image` line
to share. The [TypeScript template](https://github.com/gotempsh/temps-plugin-template)
is the same project as a repository to start from.

## List a plugin in the catalogue

[`registry/`](./registry) holds one small file per listed plugin and the
generated `catalog.json` that Temps reads. To list a plugin, open a pull request
adding `registry/<plugin-name>.json`; a new version is another pull request.
[`registry/README.md`](./registry/README.md) describes the file and what is
checked.

## Plugins in this repository

| Plugin | Description |
| --- | --- |
| [`example-plugin`](./example-plugin) | Minimal SEO crawler with a UI bundle and SQLite-backed persistence. |
| [`lighthouse-plugin`](./lighthouse-plugin) | Runs Google Lighthouse audits after every deployment and tracks Core Web Vitals over time. |
| [`indexnow-plugin`](./indexnow-plugin) | Submits deployed URLs to IndexNow-supporting search engines. |
| [`google-indexing-plugin`](./google-indexing-plugin) | Notifies the Google Indexing API when pages are published or removed. |
| [`deployment-pulse-plugin`](./deployment-pulse-plugin) | TypeScript plugin with a searchable, cross-project deployment health dashboard. |

These were written for Temps `v0.1.0-beta.65` and earlier, which ran a plugin
as an executable placed in its plugins directory. They are not published as
images yet, so a current Temps cannot add them. The executables of past
releases stay on this repository's Releases page for those versions; build one
from source with `cargo build --release -p <crate>` (Rust) or `bun run build`
in the plugin's directory (TypeScript).

## Versioning

Rust plugins pin `temps-plugin-sdk = { git = "...", tag = "vX.Y.Z" }`.
The TypeScript SDK and individual plugins use their own semantic versions
because they can release independently from Temps. Compatibility is defined by
the external-plugin protocol version.

## License

Dual-licensed under Apache 2.0 or MIT, matching the main [Temps](https://github.com/gotempsh/temps) repo. See [`LICENSE`](./LICENSE) and [`LICENSE-MIT`](./LICENSE-MIT).
