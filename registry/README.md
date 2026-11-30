# Submit a plugin

Open a pull request adding `registry/<plugin-name>.json`:

```json
{
  "repo": "your-org/your-plugin",
  "categories": ["observability"]
}
```

The filename must match `temps.name` in the repository's root `package.json`.
Only public GitHub repositories with a nonempty root `README.md` are supported,
with a root `package.json` unless the plugin is [published as an
image](#a-plugin-published-as-an-image). Monorepo paths are deliberately not supported yet;
the installer must understand paths before listings may specify them. The
generator reads metadata from a pinned commit SHA, not a mutable branch URL.

Allowed categories: `analytics`, `automation`, `databases`, `developer-tools`,
`observability`, `seo`, `security`, `other`. The first is the primary category.

The `temps` manifest may supply `title`, `summary`, `description`, `platforms`,
`docsUrl`, `logo`, and `screenshots` (objects with relative `path`, `alt`, and
optional `caption`). Logo and screenshot paths are relative to repository root.
Other fields derive from `package.json` and GitHub repository metadata.

Pull-request validation checks metadata and README availability, then installs
dependencies with lifecycle scripts disabled and compiles the root manifest's
entrypoint in a capped, offline container. It does **not** execute the plugin or
audit its security. The generated catalog records `validation.build: "passed"`
only when the tested commit matches the catalog commit. Consumers must not
present build validation as a security guarantee.

The dependency-install phase has network access to download locked packages;
only the subsequent compile phase is offline. Lifecycle scripts are disabled
during installation. This is build validation, not full network isolation or
a malware review.

## A plugin published as an image

A plugin runs on Temps as a service, from a container image. A plugin that
publishes its image can be listed by it, and Temps then adds it in one step.
This is also how a plugin that is not written in TypeScript is listed: there is
no entrypoint here to compile.

```json
{
  "repo": "your-org/your-plugin",
  "categories": ["observability"],
  "image": "ghcr.io/your-org/your-plugin:1.2.0@sha256:<digest>",
  "commit": "<full SHA the image was built from>"
}
```

- `image` is a public image in any registry, written with its registry's host
  (`ghcr.io/…`, `docker.io/…`, `registry.example.com/…`) and named by its
  `sha256` digest. A tag may be given for readers, but a tag alone is refused:
  it can be moved to other content after the listing was reviewed. The host is
  a public name on the default HTTPS port, not an address or a port.
- On `ghcr.io` the image must be under the owner of `repo`: there the two are
  the same account. No other registry ties an image to a repository, so the
  pull request that adds the listing is where that is reviewed.
- `commit` is the commit the image was built from. Metadata is read at that
  commit, so a listing does not move when the default branch does. Releasing a
  new version is a pull request that changes `image` and `commit` together.
- Metadata comes from `package.json` and its `temps` key when the repository has
  one, and otherwise from `Cargo.toml`: `version`, `description` and `authors`
  of `[package]`, and a `[package.metadata.temps]` table with the same keys as
  the `temps` manifest (`name`, `title`, `summary`, `description`, `docsUrl`,
  `logo`, `screenshots`, `permissions`).

```toml
[package.metadata.temps]
name = "your-plugin"
title = "Your plugin"
permissions = []
```

Validation asks the registry the image names for that digest, the way any
client does and without credentials, so a private image is refused. A new
package on `ghcr.io` starts private: make it public before listing it. Nothing
is built, compared with the commit, or run: the listing records
`validation.build: "not_run"`. An administrator reviews and approves the
plugin's access when adding it, as for any plugin.

Temps shows the one-step **Add** for an image listing from the first release
in which plugins run as services (after `v0.1.0-beta.65`).

## Permission requirements

Plugin authors declare `temps.permissions` in the plugin's `package.json` at the
same commit as its source. These entries describe the runtime manifest's requested
host permissions; they never grant access themselves.

```json
"permissions": [
  { "permission": "events_read", "required": false, "reason": "Enables crawls after deployments. Manual crawls work without this permission." }
]
```

Use `required: true` only when the plugin's core functionality cannot work without
that permission. Optional entries explain which feature is unavailable if denied.
Administrators explicitly approve every grant, including required permissions.
The install UI asks for required approvals before proceeding; runtime host
permission checks remain authoritative and grants can be revoked later.

Omission means requirements are unknown (legacy metadata), not that no access is
needed. Use an explicit empty array for a plugin requesting no host permissions.
Only the seven host permissions are accepted; entries must be unique, include a
boolean `required` and a nonempty explanation of at most 500 characters.
Catalog validation checks metadata shape, not whether source code tells the truth.
