import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlan, generate, imageLocation, parseListing, resolvePlugin, parsePermissions, validPath, validRef } from "./catalog";

const sha = "a".repeat(40);
const listing = { repo: "gotempsh/temps-plugin-template", categories: ["developer-tools"] };
const pkg = { name: "@your-scope/my-plugin", version: "0.1.0", description: "A hello-world native Temps plugin", author: "Your team", temps: { name: "my-plugin", title: "My plugin", category: "Development", platforms: ["linux-amd64-gnu"] } };

function fixture(packageJson: object = pkg, readme = "# My plugin\n") {
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.endsWith("/repos/gotempsh/temps-plugin-template")
      ? { full_name: listing.repo, private: false, default_branch: "main", owner: { login: "gotempsh" } }
      : url.endsWith("/commits/main") ? { sha }
      : url.endsWith("/package.json") ? packageJson : readme;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return fetcher;
}

describe("catalog submissions", () => {
  test("accepts minimal exact listing", () => expect(parseListing("my-plugin", listing)).toEqual(listing));
  test("rejects unknown keys and traversal", () => {
    expect(() => parseListing("my-plugin", { ...listing, directory: "subdir" })).toThrow("only repo, categories");
    expect(() => parseListing("my-plugin", { ...listing, repo: "gotempsh/../evil" })).toThrow("invalid GitHub");
  });
  test("resolves real template-shaped manifest at immutable commit", async () => {
    const result = await resolvePlugin("my-plugin", listing, fixture());
    expect(result.commit).toBe(sha);
    expect(result.readmeUrl).toContain(`/${sha}/README.md`);
    expect(result.validation).toEqual({ metadata: "passed", build: "not_run" });
  });
  test("rejects mismatched manifest identity", async () => {
    await expect(resolvePlugin("my-plugin", listing, fixture({ ...pkg, temps: { ...pkg.temps, name: "other" } }))).rejects.toThrow("temps.name must match");
  });
  test("rejects absent README", async () => {
    await expect(resolvePlugin("my-plugin", listing, fixture(pkg, ""))).rejects.toThrow("README.md is empty");
  });
  test("rejects asset traversal", async () => {
    await expect(resolvePlugin("my-plugin", listing, fixture({ ...pkg, temps: { ...pkg.temps, logo: "../secret" } }))).rejects.toThrow("invalid asset path");
  });
});


test('permission metadata preserves legacy unknown, explicit none and author requirements', async () => {
  expect(parsePermissions(undefined, 'demo')).toBeUndefined();
  expect(parsePermissions([], 'demo')).toEqual([]);
  const permissions = [{permission:'events_read', required:false, reason:'  Enables deployment crawls.  '}];
  const result = await resolvePlugin('my-plugin', listing, fixture({...pkg, temps:{...pkg.temps, permissions}}));
  expect(result.permissions).toEqual([{permission:'events_read', required:false, reason:'Enables deployment crawls.'}]);
  expect(parsePermissions([{permission:'projects_read', required:true, reason:'Lists projects.'}], 'demo')?.[0].required).toBe(true);
});

test('permission metadata rejects malformed, duplicate, unknown and oversized requirements', () => {
  const valid = {permission:'events_read', required:false, reason:'Deployment crawls.'};
  for (const value of [null, {}, [null], [valid,valid], [{...valid,permission:'secrets_read'}], [{...valid,required:'yes'}], [{...valid,reason:' '}], [{...valid,reason:'x'.repeat(501)}], Array(8).fill(valid), [{...valid,extra:true}]]) {
    expect(() => parsePermissions(value, 'demo')).toThrow();
  }
});

const digest = `sha256:${"b".repeat(64)}`;
const imageListing = { repo: "acme/reports-plugin", categories: ["observability"], image: `ghcr.io/acme/reports-plugin:0.3.0@${digest}`, commit: "c".repeat(40) };
const cargoToml = `
[package]
name = "reports-plugin"
version = "0.3.0"
description = "Scheduled reports for every project"
authors = ["Acme Team <team@example.com>"]

[package.metadata.temps]
name = "reports"
title = "Reports"

[[package.metadata.temps.permissions]]
permission = "projects_read"
required = true
reason = "Lists the projects to report on."
`;

type Registry = {
  /** The host the registry answers on. */
  host: string;
  /** Where it sends an anonymous client for a token; none when it needs no token. */
  realm?: string;
  service?: string;
  /** What it answers the manifest request with, instead of looking the digest up. */
  manifestStatus?: number;
};
const ghcr: Registry = { host: "ghcr.io", realm: "https://ghcr.io/token", service: "ghcr.io" };

/** A repository with no package.json, and a registry that knows one digest. */
function imageFixture({ cargo = cargoToml, published = digest, registry = ghcr }: { cargo?: string; published?: string; registry?: Registry } = {}) {
  const requests: string[] = [];
  const inits: RequestInit[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/repos/acme/reports-plugin")) return Response.json({ full_name: "acme/reports-plugin", private: false, default_branch: "main", owner: { login: "acme" } });
    if (url.endsWith("/package.json")) return new Response("Not found", { status: 404 });
    if (url.endsWith("/Cargo.toml")) return new Response(cargo);
    if (url.endsWith("/README.md")) return new Response("# Reports\n");
    if (registry.realm && url.startsWith(`${registry.realm}?`)) { inits.push(init ?? {}); return Response.json({ token: "anonymous" }); }
    if (url.startsWith(`https://${registry.host}/v2/`)) {
      inits.push(init ?? {});
      if (registry.manifestStatus) return new Response(null, { status: registry.manifestStatus, headers: { location: "http://registry.example.com/elsewhere" } });
      const authorized = new Headers(init?.headers).get("authorization") === "Bearer anonymous";
      if (registry.realm && !authorized) return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer realm="${registry.realm}",service="${registry.service ?? ""}",scope="repository:someone/else:push"` } });
      return new Response(null, { status: url.endsWith(`/manifests/${published}`) ? 200 : 404 });
    }
    return new Response("Unexpected", { status: 500 });
  }) as typeof fetch;
  return { fetcher, requests, inits };
}

describe("plugins published as an image", () => {
  test("a listing pins the image by digest and the commit it was built from", () => {
    expect(parseListing("reports", imageListing)).toEqual(imageListing);
    const { commit: _, ...withoutCommit } = imageListing;
    expect(() => parseListing("reports", withoutCommit)).toThrow("image and commit together");
    expect(() => parseListing("reports", { ...imageListing, commit: "main" })).toThrow("full SHA");
    // A tag can be moved to other content after the listing was reviewed.
    expect(() => parseListing("reports", { ...imageListing, image: "ghcr.io/acme/reports-plugin:0.3.0" })).toThrow("@sha256:");
    expect(() => parseListing("reports", { ...imageListing, image: `acme/reports-plugin@${digest}` })).toThrow("registry's host written out");
    expect(() => parseListing("reports", { ...imageListing, image: `ghcr.io/someone-else/reports-plugin@${digest}` })).toThrow("owner of acme/reports-plugin");
  });

  test("an image listing may sit in a subdirectory, but names its commit rather than a ref", async () => {
    expect(() => parseListing("reports", { ...imageListing, ref: "main" })).toThrow("names its commit, not a ref");
    expect(parseListing("reports", { ...imageListing, path: "plugins/reports" })).toEqual({ ...imageListing, path: "plugins/reports" });
    const { fetcher, requests } = imageFixture();
    const plugin = await resolvePlugin("reports", { ...imageListing, path: "plugins/reports" }, fetcher);
    const base = `https://raw.githubusercontent.com/acme/reports-plugin/${imageListing.commit}/plugins/reports`;
    expect(requests).toContain(`GET ${base}/Cargo.toml`);
    expect(plugin.readmeUrl).toBe(`${base}/README.md`);
    expect(plugin.path).toBe("plugins/reports");
    // Hosts reject a ref they would follow for content an image pins.
    expect(plugin.ref).toBeUndefined();
    expect(buildPlan([plugin])).toEqual([]);
  });

  test("metadata comes from Cargo.toml at the pinned commit, and the image is checked to exist", async () => {
    const { fetcher, requests } = imageFixture();
    const result = await resolvePlugin("reports", imageListing, fetcher);
    expect(result).toMatchObject({
      name: "reports", title: "Reports", latestVersion: "0.3.0", author: "Acme Team",
      summary: "Scheduled reports for every project", commit: imageListing.commit, image: imageListing.image,
      permissions: [{ permission: "projects_read", required: true, reason: "Lists the projects to report on." }],
      validation: { metadata: "passed", build: "not_run" },
    });
    expect(result.readmeUrl).toContain(`/${imageListing.commit}/README.md`);
    // The default branch is not followed: the listing says which commit.
    expect(requests.some(request => request.includes("/commits/"))).toBe(false);
    expect(requests).toContain(`HEAD https://ghcr.io/v2/acme/reports-plugin/manifests/${digest}`);
    // The token is asked for this repository and pull only, whatever scope the registry suggested.
    expect(requests).toContain("GET https://ghcr.io/token?service=ghcr.io&scope=repository%3Aacme%2Freports-plugin%3Apull");
  });

  test("an image nobody can pull is refused", async () => {
    const { fetcher } = imageFixture({ published: `sha256:${"d".repeat(64)}` });
    await expect(resolvePlugin("reports", imageListing, fetcher)).rejects.toThrow("no public image has this digest");
  });

  test("a crate without the temps table, or listed without an image, is refused", async () => {
    await expect(resolvePlugin("reports", imageListing, imageFixture({ cargo: '[package]\nname = "x"\n' }).fetcher)).rejects.toThrow("[package.metadata.temps]");
    const { repo, categories } = imageListing;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/commits/main") ? Response.json({ sha }) : imageFixture().fetcher(input, init)) as typeof fetch;
    await expect(resolvePlugin("reports", { repo, categories }, fetcher)).rejects.toThrow("listed by its image and commit");
  });

  test("only plugins listed as source are compiled, and the catalog is version 2", async () => {
    const root = await mkdtemp(join(tmpdir(), "catalog-"));
    await mkdir(join(root, "registry"));
    await writeFile(join(root, "registry/reports.json"), JSON.stringify(imageListing));
    const catalog = await generate(root, imageFixture().fetcher);
    expect(catalog.schema_version).toBe(2);
    expect(catalog.plugins.map(plugin => plugin.name)).toEqual(["reports"]);
    expect(buildPlan(catalog.plugins)).toEqual([]);
    const compiled = await resolvePlugin("my-plugin", listing, fixture());
    expect(buildPlan([...catalog.plugins, compiled])).toEqual([{ repository: compiled.repository, path: "", ref: "main", commit: sha }]);
  });

  const elsewhere = [
    { name: "Docker Hub", image: `docker.io/acme/reports:0.3.0@${digest}`, registry: { host: "registry-1.docker.io", realm: "https://auth.docker.io/token", service: "registry.docker.io" }, manifest: `https://registry-1.docker.io/v2/acme/reports/manifests/${digest}` },
    { name: "a registry that needs no token", image: `registry.example.com/team/reports@${digest}`, registry: { host: "registry.example.com" }, manifest: `https://registry.example.com/v2/team/reports/manifests/${digest}` },
  ];
  for (const { name, image, registry, manifest } of elsewhere) {
    test(`an image on ${name} is listed by its digest, whoever owns it there`, async () => {
      const { fetcher, requests, inits } = imageFixture({ registry });
      const result = await resolvePlugin("reports", { ...imageListing, image }, fetcher);
      expect(result).toMatchObject({ image, validation: { metadata: "passed", build: "not_run" } });
      expect(requests).toContain(`HEAD ${manifest}`);
      // Every request to a registry is bounded and never follows a redirect.
      expect(inits.length).toBeGreaterThan(0);
      for (const init of inits) {
        expect(init.redirect).toBe("manual");
        expect(init.signal).toBeInstanceOf(AbortSignal);
      }
    });

    test(`an image on ${name} named by a tag alone is refused`, () => {
      const tagged = image.slice(0, image.indexOf("@"));
      expect(() => parseListing("reports", { ...imageListing, image: tagged.includes(":") ? tagged : `${tagged}:0.3.0` })).toThrow("@sha256:");
    });
  }

  test("Docker Hub is asked on the host its registry answers on, with official images under library/", () => {
    expect(imageLocation(`docker.io/acme/reports@${digest}`)).toEqual({ host: "registry-1.docker.io", repository: "acme/reports", digest });
    expect(imageLocation(`docker.io/reports:1.0@${digest}`)).toEqual({ host: "registry-1.docker.io", repository: "library/reports", digest });
    expect(imageLocation(`ghcr.io/acme/reports-plugin@${digest}`)).toEqual({ host: "ghcr.io", repository: "acme/reports-plugin", digest });
  });

  test("a registry is a public host name: no address, port, local name or missing host", () => {
    for (const image of [`127.0.0.1/acme/reports@${digest}`, `registry.example.com:5000/acme/reports@${digest}`, `localhost/acme/reports@${digest}`, `acme/reports@${digest}`, `REGISTRY.example.com/acme/reports@${digest}`, `registry.example.com/acme/../reports@${digest}`, `registry.example.com/${"a".repeat(400)}@${digest}`]) {
      expect(imageLocation(image)).toBeNull();
      expect(() => parseListing("reports", { ...imageListing, image })).toThrow("registry's host written out");
    }
  });

  test("a registry that redirects, or sends an anonymous client somewhere that is not a public HTTPS host, is refused", async () => {
    const image = `registry.example.com/team/reports@${digest}`;
    const redirected = imageFixture({ registry: { host: "registry.example.com", manifestStatus: 307 } });
    await expect(resolvePlugin("reports", { ...imageListing, image }, redirected.fetcher)).rejects.toThrow("no public image has this digest (307)");
    expect(redirected.requests.some(request => request.includes("elsewhere"))).toBe(false);
    for (const realm of ["http://registry.example.com/token", "https://127.0.0.1/token", "https://registry.example.com:8443/token", "https://user:secret@registry.example.com/token", "not a url"]) {
      const { fetcher, requests } = imageFixture({ registry: { host: "registry.example.com", realm } });
      await expect(resolvePlugin("reports", { ...imageListing, image }, fetcher)).rejects.toThrow("offers no anonymous token");
      expect(requests.filter(request => request.includes("token"))).toEqual([]);
    }
  });

  test("a registry that does not answer is reported with the image and the host", async () => {
    const image = `registry.example.com/team/reports@${digest}`;
    const inner = imageFixture().fetcher;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://registry.example.com/")) throw new Error("The operation timed out.");
      return inner(input, init);
    }) as typeof fetch;
    await expect(resolvePlugin("reports", { ...imageListing, image }, fetcher)).rejects.toThrow(`${image}: registry.example.com could not be asked for this image (The operation timed out.)`);
  });
});

for (const path of ["../evil", "/absolute", "a//b", "a/./b", "a/../b", "a/", "a\\b", "%2e%2e/x", ".git/x", "a/.GIT/x", "x".repeat(513)]) {
  test(`rejects unsafe path ${path}`, () => expect(() => parseListing("my-plugin", { ...listing, path })).toThrow("invalid plugin path"));
}
for (const ref of ["", "--upload-pack=evil", "x..y", "main:evil", "a b"]) {
  test(`rejects unsafe ref ${ref}`, () => expect(() => parseListing("my-plugin", { ...listing, ref })).toThrow("invalid Git ref"));
}
test("pins a subdirectory at a slash-containing ref and makes assets directory-relative", async () => {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input); calls.push(url);
    if (url.endsWith(`/repos/${listing.repo}`)) return Response.json({ full_name: listing.repo, default_branch: "main", private: false });
    if (url.endsWith("/commits/release%2Fv1")) return Response.json({ sha });
    if (url.endsWith(`/${sha}/plugins/demo/package.json`)) return Response.json({ ...pkg, temps: { ...pkg.temps, logo: "assets/logo.png" } });
    if (url.endsWith(`/${sha}/plugins/demo/README.md`)) return new Response("# Demo");
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
  const result = await resolvePlugin("my-plugin", { ...listing, path: "plugins/demo", ref: "release/v1" }, fetcher);
  expect(result.path).toBe("plugins/demo");
  expect(result.ref).toBe("release/v1");
  expect(result.logoUrl).toEndWith(`/${sha}/plugins/demo/assets/logo.png`);
  expect(result.readmeUrl).toEndWith(`/${sha}/plugins/demo/README.md`);
  expect(buildPlan([result])[0]).toEqual({ repository: result.repository, commit: sha, path: "plugins/demo", ref: "release/v1" });
  expect(calls.some(url => url.endsWith("/commits/main"))).toBe(false);
});
test("missing custom ref fails without falling back to default branch", async () => {
  const fetcher = (async (input: RequestInfo | URL) => String(input).includes("/commits/")
    ? new Response("missing", { status: 404 }) : Response.json({ full_name: listing.repo, default_branch: "main" })) as typeof fetch;
  await expect(resolvePlugin("my-plugin", { ...listing, ref: "missing" }, fetcher)).rejects.toThrow("404");
});

test("multiple paths in one repository generate v2, but duplicate source paths fail", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "catalog-paths-"));
  try {
    await mkdir(join(root, "registry"));
    await writeFile(join(root, "registry/my-plugin.json"), JSON.stringify({ ...listing, path: "plugins/a" }));
    await writeFile(join(root, "registry/other.json"), JSON.stringify({ ...listing, path: "plugins/b" }));
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/plugins/b/package.json")) return Response.json({ ...pkg, temps: { ...pkg.temps, name: "other" } });
      return fixture()(input);
    }) as typeof fetch;
    const catalog = await generate(root, fetcher);
    expect(catalog.schema_version).toBe(2);
    expect(catalog.plugins.map(p => p.path)).toEqual(["plugins/a", "plugins/b"]);
    await writeFile(join(root, "registry/other.json"), JSON.stringify({ ...listing, path: "plugins/a", ref: "v2" }));
    await expect(generate(root, fetcher)).rejects.toThrow("duplicate repository and path");
  } finally { await rm(root, { recursive: true, force: true }); }
});
