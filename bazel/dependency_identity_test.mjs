// Regression test for the npm dependency cache's content identity.
//
// Two properties matter, and both are asserted here:
//
//   * The installed `node_modules` tree is the one `package-lock.json` names. A stale tree from
//     an earlier lockfile reused through the shared disk cache fails immediately.
//   * The marker `@npm//:root` carries the deterministic identity of the committed dependency
//     inputs. The `dir_artifact` action keys on the marker, so changing package.json or
//     package-lock.json changes the action key and invalidates every typecheck and test action
//     that reads the tree. The identity function is tested for determinism and sensitivity to
//     manifest, lockfile, platform and arch changes.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { dependencyIdentity } from "./dependency_identity.mjs";

const [treePath, markerPath, packageJsonPath, packageLockPath] = process.argv.slice(2);
if (!treePath || !markerPath || !packageJsonPath || !packageLockPath) {
  console.error(
    "usage: dependency_identity_test.mjs <node_modules> <marker> <package.json> <package-lock.json>",
  );
  process.exit(2);
}

const marker = fs.readFileSync(markerPath, "utf8").trim();
assert.match(marker, /^v1:sha256:[0-9a-f]{64}$/, "marker must carry a content identity, not be empty");
assert.equal(
  marker,
  dependencyIdentity({
    packageJson: fs.readFileSync(packageJsonPath),
    lockfile: fs.readFileSync(packageLockPath),
  }),
  "@npm marker must equal the identity of package.json + package-lock.json on this platform",
);

const lock = JSON.parse(fs.readFileSync(packageLockPath, "utf8"));
const locked = lock.packages || {};
const mismatches = [];
let checked = 0;
for (const [lockPath, entry] of Object.entries(locked)) {
  if (!lockPath.startsWith("node_modules/") || entry.link) continue;
  const relative = lockPath.slice("node_modules/".length);
  const packageJson = path.join(treePath, relative, "package.json");
  if (!fs.existsSync(packageJson)) {
    if (!entry.optional) mismatches.push(`${lockPath}: required package is missing`);
    continue;
  }
  if (!entry.version) continue;
  const installed = JSON.parse(fs.readFileSync(packageJson, "utf8"));
  if (installed.version !== entry.version) {
    mismatches.push(`${lockPath}: installed ${installed.version}, lockfile ${entry.version}`);
  }
  checked++;
}
assert.ok(checked > 0, "package-lock.json must describe installed packages to compare");
assert.deepEqual(mismatches, [], "installed node_modules must match the lockfile, not a cached older tree");

const base = dependencyIdentity({
  packageJson: '{"name":"fixture"}\n',
  lockfile: '{"lockfileVersion":3}\n',
  platform: "linux",
  arch: "x64",
});
assert.equal(
  base,
  dependencyIdentity({
    packageJson: '{"name":"fixture"}\n',
    lockfile: '{"lockfileVersion":3}\n',
    platform: "linux",
    arch: "x64",
  }),
  "identity must be deterministic for identical inputs",
);
assert.notEqual(
  base,
  dependencyIdentity({
    packageJson: '{"name":"fixture"}\n',
    lockfile: '{"lockfileVersion":3,"packages":{}}\n',
    platform: "linux",
    arch: "x64",
  }),
  "a lockfile change must change identity",
);
assert.notEqual(
  base,
  dependencyIdentity({
    packageJson: '{"name":"changed"}\n',
    lockfile: '{"lockfileVersion":3}\n',
    platform: "linux",
    arch: "x64",
  }),
  "a package.json change must change identity",
);
assert.notEqual(
  base,
  dependencyIdentity({
    packageJson: '{"name":"fixture"}\n',
    lockfile: '{"lockfileVersion":3}\n',
    platform: "darwin",
    arch: "arm64",
  }),
  "platform/arch must change identity for platform-specific optional packages",
);

console.log(`dependency identity verified (${checked} locked packages)`);
