#!/usr/bin/env node
// Reproducible content identity for the npm dependency tree.
//
// The `@npm` repository rule turns `package.json` and `package-lock.json` into a `node_modules`
// directory with `npm ci`. Bazel can only key the downstream tree-artifact action on its
// declared file inputs, so `@npm` exposes a marker whose contents are this identity: a digest
// of those committed inputs plus the target platform/arch (the lockfile lists optional
// packages for several platforms, and npm installs only the subset matching the host). Without
// a non-empty, input-derived marker the `dir_artifact` action key was constant across lockfile
// changes and the shared disk cache served an older tree.
//
// Run directly with package.json and package-lock.json to print the identity.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DOMAIN = "pi-gchat-bridge:dependency-identity:v1\0";

function frame(hash, label, payload) {
  hash.update(Buffer.from(label + "\0", "utf8"));
  hash.update(Buffer.from(String(payload.length) + ":", "utf8"));
  hash.update(payload);
  hash.update(Buffer.from("\0", "utf8"));
}

export function dependencyIdentity({
  packageJson,
  lockfile,
  platform = process.platform,
  arch = process.arch,
}) {
  const hash = crypto.createHash("sha256");
  hash.update(Buffer.from(DOMAIN, "utf8"));
  frame(hash, "platform", Buffer.from(platform, "utf8"));
  frame(hash, "arch", Buffer.from(arch, "utf8"));
  frame(hash, "package.json", Buffer.isBuffer(packageJson) ? packageJson : Buffer.from(packageJson));
  frame(hash, "package-lock.json", Buffer.isBuffer(lockfile) ? lockfile : Buffer.from(lockfile));
  return "v1:sha256:" + hash.digest("hex");
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invoked) {
  const [packageJsonPath, lockfilePath] = process.argv.slice(2);
  if (!packageJsonPath || !lockfilePath) {
    console.error("usage: dependency_identity.mjs <package.json> <package-lock.json>");
    process.exit(2);
  }
  process.stdout.write(
    dependencyIdentity({
      packageJson: fs.readFileSync(packageJsonPath),
      lockfile: fs.readFileSync(lockfilePath),
    }) + "\n",
  );
}
