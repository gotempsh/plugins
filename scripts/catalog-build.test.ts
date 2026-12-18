import { expect, test } from "bun:test";

for (const path of ["../.github/workflows/catalog.yml", "./validate-build.sh"]) {
  test(`${path}: catalog containers use the bind-mount owner's identity`, async () => {
    const source = await Bun.file(new URL(path, import.meta.url)).text();
    const commands = source.split("\n").filter(line => line.includes("docker run --rm"));
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(command).toContain('--user "$(id -u):$(id -g)"');
      expect(command).toContain('-e HOME=/tmp');
      expect(command).toContain('--cap-drop=ALL');
      expect(command).toContain('--security-opt=no-new-privileges');
    }
    if (path === "./validate-build.sh") {
      expect(source).toContain('--network=none');
      expect(source).toContain('--ignore-scripts');
    } else expect(source).toContain("bash scripts/validate-build.sh");
  });
}

// The workflow runs validate-build.sh for both PR and refresh builds, so the
// build limits live there.
for (const path of ["./validate-build.sh"]) {
  test(`${path}: dependency extraction has bounded space for frontend toolchains`, async () => {
    const source = await Bun.file(new URL(path, import.meta.url)).text();
    const buildLimits = source.split("\n").filter(line => line.includes("--memory=2g"));
    expect(buildLimits.length).toBeGreaterThan(0);
    for (const line of buildLimits) {
      expect(line).toContain("--tmpfs /tmp:rw,nosuid,nodev,size=512m");
    }
  });
}

test("the published catalog is version 2, and only a listing pinned by digest may skip the compile check", async () => {
  const source = await Bun.file(new URL("../.github/workflows/catalog.yml", import.meta.url)).text();
  expect(source).toContain(".schema_version == 2");
  expect(source).toContain('@sha256:[a-f0-9]{64}$")) and .validation.build == "not_run"');
  expect(source).toContain('else .validation.build == "passed" end');
});
