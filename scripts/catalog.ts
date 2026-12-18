import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const API = "https://api.github.com";
const categoryLabels: Record<string, string> = { analytics: "Analytics", automation: "Integrations", databases: "Data", "developer-tools": "Development", observability: "Observability", seo: "SEO", security: "Security", other: "Other" };
const categories = new Set(Object.keys(categoryLabels));
const repoPattern = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})\/[a-zA-Z0-9._-]{1,100}$/;
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const shaPattern = /^[a-f0-9]{40}$/;
// An image named by its content, in any public registry, with the registry's
// host written out: `<registry>/<name>[:tag]@sha256:<digest>`. A tag alone can
// be moved to other content after the listing is reviewed. The host is a DNS
// name on the default HTTPS port: no address literal, no port.
const imagePattern = /^((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})\/([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*)(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?@(sha256:[a-f0-9]{64})$/;
const registryHostPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const REGISTRY_TIMEOUT_MS = 15_000;

/** Where an image is asked for: Docker Hub's registry answers on another host than its name. */
export function imageLocation(image: string): { host: string; repository: string; digest: string } | null {
  const match = image.length <= 400 ? imagePattern.exec(image) : null;
  if (!match) return null;
  const [, registry, repository, digest] = match;
  if (registry === "docker.io" || registry === "index.docker.io" || registry === "registry-1.docker.io") {
    // An official image is written with one part and kept under `library/`.
    return { host: "registry-1.docker.io", repository: repository.includes("/") ? repository : `library/${repository}`, digest };
  }
  return { host: registry, repository, digest };
}

/**
 * A plugin compiled from its TypeScript source lists `repo` and `categories`,
 * and follows its default branch. A plugin published as a container image
 * also pins `image` and the `commit` that image was built from.
 */
export type Listing = { repo: string; categories: string[]; image?: string; commit?: string; path?: string; ref?: string };
export type CatalogPermission = { permission: string; required: boolean; reason: string };
const permissionNames = new Set(['ai_generate', 'projects_read', 'environments_read', 'deployments_read', 'events_read', 'api_read', 'api_write']);

export function parsePermissions(value: unknown, context: string): CatalogPermission[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > permissionNames.size) throw new Error(`${context}: permissions must be an array of at most seven entries`);
  const seen = new Set<string>();
  return value.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${context}: invalid permission entry`);
    const { permission, required, reason } = entry;
    if (Object.keys(entry).sort().join(',') !== 'permission,reason,required' || !permissionNames.has(permission) || seen.has(permission) || typeof required !== 'boolean' || typeof reason !== 'string' || !reason.trim() || Array.from(reason).length > 500) throw new Error(`${context}: invalid or duplicate permission requirement`);
    seen.add(permission);
    return { permission, required, reason: reason.trim() };
  });
}

export type CatalogPlugin = {
  permissions?: CatalogPermission[];
  name: string; title: string; summary: string; description: string; author: string;
  category: string; repository: string; path?: string; ref?: string; docsUrl: string | null; logoUrl: string | null;
  screenshots: { url: string; alt: string; caption: string }[];
  latestVersion: string; platforms: string[]; commit: string; readmeUrl: string;
  /** Present when the plugin is added from a published image, named by digest. */
  image?: string;
  validation: { metadata: "passed"; build: "not_run" | "passed" };
};

/** Same canonical, repository-relative selector accepted by the host installer. */
export function validPath(path: string): boolean {
  return path.length <= 512 && (path === "" || path.split("/").every(part =>
    /^[A-Za-z0-9_.-]+$/.test(part) && ![".", "..", ".git"].includes(part.toLowerCase())));
}

export function validRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 128 && !ref.startsWith("-") &&
    /^[A-Za-z0-9_./-]+$/.test(ref) && !ref.includes("..");
}


export function parseListing(filename: string, value: unknown): Listing {
  if (!namePattern.test(filename)) throw new Error(`Invalid listing filename: ${filename}`);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${filename}: expected object`);
  const data = value as Record<string, unknown>;
  const keys = Object.keys(data);
  if (keys.some(key => !["categories", "repo", "path", "ref", "image", "commit"].includes(key))) throw new Error(`${filename}: only repo, categories, path and ref are allowed, with image and commit together for a plugin published as an image`);
  if (("image" in data) !== ("commit" in data)) throw new Error(`${filename}: list image and commit together`);
  // An image listing pins the commit its image was built from; a ref only
  // chooses what a source listing follows.
  if ("image" in data && "ref" in data) throw new Error(`${filename}: a listing with an image names its commit, not a ref`);
  if (data.path !== undefined && (typeof data.path !== "string" || !data.path || !validPath(data.path))) throw new Error(`${filename}: invalid plugin path`);
  if (data.ref !== undefined && (typeof data.ref !== "string" || !validRef(data.ref))) throw new Error(`${filename}: invalid Git ref`);
  if (typeof data.repo !== "string" || !repoPattern.test(data.repo) || data.repo.includes("..")) throw new Error(`${filename}: invalid GitHub owner/repo`);
  if ("image" in data) {
    const image = typeof data.image === "string" ? imageLocation(data.image) : null;
    if (!image) throw new Error(`${filename}: image must be <registry>/<name>@sha256:<digest>, with the registry's host written out`);
    // On ghcr.io an image is published under the account that owns the listed
    // repository. Other registries have no such tie to check.
    if (image.host === "ghcr.io" && (!image.repository.includes("/") || image.repository.split("/")[0] !== data.repo.split("/")[0].toLowerCase())) throw new Error(`${filename}: image must belong to the owner of ${data.repo}`);
    if (typeof data.commit !== "string" || !shaPattern.test(data.commit)) throw new Error(`${filename}: commit must be the full SHA the image was built from`);
  }
  if (!Array.isArray(data.categories) || data.categories.length === 0 || data.categories.some(c => typeof c !== "string" || !categories.has(c)) || new Set(data.categories).size !== data.categories.length) throw new Error(`${filename}: invalid categories`);
  return data as Listing;
}

async function githubJson(url: string, fetcher: typeof fetch): Promise<any> {
  const response = await fetcher(url, { headers: { Accept: "application/vnd.github+json", "User-Agent": "temps-plugin-catalog", ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) } });
  if (!response.ok) throw new Error(`GitHub request failed (${response.status}): ${url}`);
  return response.json();
}

async function githubText(repo: string, sha: string, path: string, fetcher: typeof fetch): Promise<string>;
async function githubText(repo: string, sha: string, path: string, fetcher: typeof fetch, optional: true): Promise<string | null>;
async function githubText(repo: string, sha: string, path: string, fetcher: typeof fetch, optional = false): Promise<string | null> {
  const response = await fetcher(`https://raw.githubusercontent.com/${repo}/${sha}/${path}`);
  if (optional && response.status === 404) return null;
  if (!response.ok) throw new Error(`${repo}@${sha}: missing ${path} (${response.status})`);
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > 1024 * 1024) throw new Error(`${repo}@${sha}: ${path} too large`);
  const text = await response.text();
  if (text.length > 1024 * 1024) throw new Error(`${repo}@${sha}: ${path} too large`);
  return text;
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${context}: missing nonempty string`);
  return value.trim();
}

/** What a listing shows, read from the plugin's own repository at one commit. */
type Source = { manifest: any; version: unknown; description: unknown; displayName: unknown; author: unknown; compiled: boolean };

/**
 * `package.json` and its `temps` key, or for a plugin that has none (one not
 * written in TypeScript) `Cargo.toml` and its `[package.metadata.temps]` table.
 */
async function readSource(repo: string, sha: string, fetcher: typeof fetch, prefix = ""): Promise<Source> {
  const packageJson = await githubText(repo, sha, `${prefix}package.json`, fetcher, true);
  if (packageJson !== null) {
    const pkg = JSON.parse(packageJson);
    if (!pkg?.temps || typeof pkg.temps !== "object") throw new Error(`${repo}: package.json missing temps manifest`);
    return { manifest: pkg.temps, version: pkg.version, description: pkg.description, displayName: pkg.displayName, author: typeof pkg.author === "string" ? pkg.author : pkg.author?.name, compiled: true };
  }
  const cargoToml = await githubText(repo, sha, `${prefix}Cargo.toml`, fetcher, true);
  if (cargoToml === null) throw new Error(`${repo}@${sha}: missing ${prefix}package.json or ${prefix}Cargo.toml`);
  const crate = (Bun.TOML.parse(cargoToml) as any)?.package;
  const manifest = crate?.metadata?.temps;
  if (!manifest || typeof manifest !== "object") throw new Error(`${repo}: Cargo.toml missing [package.metadata.temps]`);
  const author = Array.isArray(crate.authors) && typeof crate.authors[0] === "string" ? crate.authors[0].replace(/\s*<[^>]*>\s*$/, "") : undefined;
  return { manifest, version: crate.version, description: crate.description, displayName: undefined, author, compiled: false };
}

const manifestTypes = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json";

/** One request to a registry: HTTPS, no credentials of ours, bounded, never redirected. */
function askRegistry(url: string, fetcher: typeof fetch, init: RequestInit = {}): Promise<Response> {
  return fetcher(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });
}

/** The `Bearer` challenge a registry answers an anonymous request with. */
function tokenUrl(challenge: string | null, repository: string): string | null {
  if (!challenge || !/^Bearer\s/i.test(challenge)) return null;
  const field = (name: string) => new RegExp(`${name}="([^"]{1,300})"`).exec(challenge)?.[1];
  const realm = field("realm");
  if (!realm) return null;
  let url: URL;
  try { url = new URL(realm); } catch { return null; }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "" || !registryHostPattern.test(url.hostname)) return null;
  const service = field("service");
  if (service) url.searchParams.set("service", service);
  // The scope is ours, not the registry's: one repository, pull only.
  url.searchParams.set("scope", `repository:${repository}:pull`);
  return url.toString();
}

/**
 * The image a listing names must exist and be pullable by anyone, asked the
 * way any client asks: the manifest by digest, and when the registry wants a
 * token first, the anonymous one it hands to everybody.
 */
async function verifyImage(image: string, fetcher: typeof fetch): Promise<void> {
  const location = imageLocation(image);
  if (!location) throw new Error(`${image}: not an image pinned by digest`);
  const manifest = `https://${location.host}/v2/${location.repository}/manifests/${location.digest}`;
  const ask = (token?: string) => askRegistry(manifest, fetcher, { method: "HEAD", headers: { Accept: manifestTypes, ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  let found: Response;
  try {
    found = await ask();
    if (found.status === 401) {
      const url = tokenUrl(found.headers.get("www-authenticate"), location.repository);
      if (!url) throw new Error(`${image}: image is not public (the registry offers no anonymous token)`);
      const granted = await askRegistry(url, fetcher);
      const body = granted.ok ? await granted.json() : undefined;
      const token = body?.token ?? body?.access_token;
      if (typeof token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw new Error(`${image}: image is not public (${granted.status})`);
      found = await ask(token);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${image}: `)) throw error;
    throw new Error(`${image}: ${location.host} could not be asked for this image (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!found.ok) throw new Error(`${image}: no public image has this digest (${found.status})`);
}

export async function resolvePlugin(name: string, listing: Listing, fetcher: typeof fetch = fetch): Promise<CatalogPlugin> {
  const repo = await githubJson(`${API}/repos/${listing.repo}`, fetcher);
  if (repo.private || repo.full_name?.toLowerCase() !== listing.repo.toLowerCase()) throw new Error(`${listing.repo}: repository is private or renamed`);
  // An image was built from one commit, so its listing names it. A plugin
  // compiled from source follows its ref, or the default branch.
  let sha = listing.commit;
  let ref: string | undefined;
  if (sha === undefined) {
    ref = requiredString(listing.ref ?? repo.default_branch, `${listing.repo} default branch`);
    const commit = await githubJson(`${API}/repos/${listing.repo}/commits/${encodeURIComponent(ref)}`, fetcher);
    sha = requiredString(commit.sha, `${listing.repo} commit`);
  }
  if (!shaPattern.test(sha)) throw new Error(`${listing.repo}: invalid commit SHA`);
  const prefix = listing.path ? `${listing.path}/` : "";
  const source = await readSource(listing.repo, sha, fetcher, prefix);
  const { manifest } = source;
  // Only a TypeScript entrypoint is compiled here to check a source listing.
  if (!source.compiled && listing.image === undefined) throw new Error(`${listing.repo}: a plugin without package.json is listed by its image and commit`);
  if (requiredString(manifest.name, `${listing.repo} temps.name`) !== name) throw new Error(`${listing.repo}: temps.name must match ${name}`);
  if (listing.image !== undefined) await verifyImage(listing.image, fetcher);
  const readme = await githubText(listing.repo, sha, `${prefix}README.md`, fetcher);
  if (!readme.trim()) throw new Error(`${listing.repo}: README.md is empty`);
  const title = requiredString(manifest.title ?? source.displayName ?? name, `${listing.repo} title`);
  const summary = requiredString(manifest.summary ?? source.description, `${listing.repo} summary`);
  const description = requiredString(manifest.description ?? source.description, `${listing.repo} description`);
  const author = source.author;
  const version = requiredString(source.version, `${listing.repo} version`);
  const platforms = Array.isArray(manifest.platforms) ? manifest.platforms : [];
  if (platforms.some((p: unknown) => typeof p !== "string" || !/^[a-z0-9_-]+$/.test(p))) throw new Error(`${listing.repo}: invalid platforms`);
  const permissions = parsePermissions(manifest.permissions, `${listing.repo} temps.permissions`);
  const rawBase = `https://raw.githubusercontent.com/${listing.repo}/${sha}${listing.path ? `/${listing.path}` : ""}`;
  const asset = (path: unknown): string | null => {
    if (path == null) return null;
    if (typeof path !== "string" || !path || !validPath(path)) throw new Error(`${listing.repo}: invalid asset path`);
    return `${rawBase}/${path}`;
  };
  const shots = manifest.screenshots ?? [];
  if (!Array.isArray(shots) || shots.length > 8) throw new Error(`${listing.repo}: invalid screenshots`);
  return {
    ...(permissions !== undefined ? { permissions } : {}),
    name, title, summary, description, author: requiredString(author ?? repo.owner?.login, `${listing.repo} author`),
    category: categoryLabels[listing.categories[0]], repository: `https://github.com/${listing.repo}`,
    ...(listing.image !== undefined ? { image: listing.image } : {}),
    ...(listing.path ? { path: listing.path } : {}),
    ...(ref !== undefined ? { ref } : {}),
    docsUrl: typeof manifest.docsUrl === "string" && /^https:\/\//.test(manifest.docsUrl) ? manifest.docsUrl : null,
    logoUrl: asset(manifest.logo), screenshots: shots.map((shot: any) => {
      const url = asset(shot?.path);
      if (!url) throw new Error(`${listing.repo}: screenshot needs path`);
      return { url, alt: requiredString(shot.alt, `${listing.repo} screenshot alt`), caption: shot.caption ?? "" };
    }),
    latestVersion: version, platforms, commit: sha, readmeUrl: `${rawBase}/README.md`,
    validation: { metadata: "passed", build: "not_run" },
  };
}

export async function generate(root: string, fetcher: typeof fetch = fetch) {
  const registry = join(root, "registry");
  const names = (await readdir(registry)).filter(name => name.endsWith(".json") && name !== "catalog.json").sort();
  const plugins: CatalogPlugin[] = [];
  const repos = new Set<string>();
  for (const filename of names) {
    const name = filename.slice(0, -5);
    const listing = parseListing(name, JSON.parse(await readFile(join(registry, filename), "utf8")));
    const identity = `${listing.repo.toLowerCase()}#${listing.path ?? ""}`;
    if (repos.has(identity)) throw new Error(`${filename}: duplicate repository and path`);
    repos.add(identity);
    plugins.push(await resolvePlugin(name, listing, fetcher));
  }
  // Version 2 is the one in which a listing may name an image or a path.
  return { schema_version: 2, generated_at: new Date().toISOString(), plugins };
}

/**
 * The plugins this repository compiles to check them: the ones listed as
 * source, each at its commit and within its path. An image is built by its
 * author and is only checked to exist.
 */
export function buildPlan(plugins: CatalogPlugin[]) {
  return plugins.filter(plugin => plugin.image === undefined).map(plugin => ({ repository: plugin.repository, path: plugin.path ?? "", ref: plugin.ref, commit: plugin.commit }));
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const mode = process.argv[2];
  if (mode !== "--check" && mode !== "--write" && mode !== "--plan") throw new Error("Usage: bun scripts/catalog.ts --check|--write|--plan");
  const catalog = await generate(root);
  if (mode === "--plan") {
    console.log(JSON.stringify(buildPlan(catalog.plugins)));
    process.exit(0);
  }
  if (mode === "--write") {
    if (process.env.CATALOG_BUILD_VERIFIED === "1") {
      const plan = JSON.parse(await readFile(join(root, ".catalog-build-plan.json"), "utf8"));
      if (!Array.isArray(plan) || JSON.stringify(plan) !== JSON.stringify(buildPlan(catalog.plugins))) {
        throw new Error("Build plan does not match resolved catalog commits");
      }
      for (const plugin of catalog.plugins) if (plugin.image === undefined) plugin.validation.build = "passed";
    }
    await writeFile(join(root, "registry/catalog.json"), `${JSON.stringify(catalog, null, 2)}\n`);
  }
  console.log(`Validated ${catalog.plugins.length} plugin listing(s)`);
}
