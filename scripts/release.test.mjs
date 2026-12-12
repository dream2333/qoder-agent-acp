import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFiles, checkRegistry, checkTag, hasAsset, planRelease } from "./release.mjs";

const manifest = { name: "qoder-agent-acp", version: "1.2.10" };
const lock = { ...manifest, packages: { "": manifest } };
const tag = "v" + manifest.version;
const file = `${manifest.name}-${manifest.version}.tgz`;

test("normal pushes skip releases and manual runs only exercise the package", () => {
  assert.deepEqual(planRelease(manifest, lock, "1.2.10", "push"), { pack: false, publish: false });
  assert.deepEqual(planRelease(manifest, lock, undefined, "workflow_dispatch"), { pack: true, publish: false });
  assert.throws(() => planRelease(manifest, lock, "1.2.9", "pull_request"));
});

test("a stable patch, minor or major bump triggers the release", () => {
  for (const before of ["1.2.9", "1.1.100", "0.99.0"]) {
    assert.deepEqual(planRelease(manifest, lock, before, "push"), { pack: true, publish: true });
  }
});

test("reject downgrades, ambiguous versions, wrong package and drift in either lockfile version", () => {
  for (const invalid of ["1.3.0", "01.2.3", "1.2.9-rc.1", "1.0", undefined]) {
    assert.throws(() => planRelease(manifest, lock, invalid, "push"));
  }
  assert.throws(() => planRelease({ ...manifest, name: "another" }, lock, "1.2.9", "push"));
  assert.throws(() => planRelease(manifest, { ...lock, version: "1.2.9" }, "1.2.9", "push"));
  const packages = { "": { ...manifest, version: "1.2.9" } };
  assert.throws(() => planRelease(manifest, { ...lock, packages }, "1.2.9", "push"));
});

test("packaging catches stale compiled files, missing launchers and accidental secrets", () => {
  const modules = ["index.ts", "tests"];
  const files = [
    "bin/qoder-agent-acp",
    "bin/claude-agent-acp",
    "LICENSE",
    "README.en.md",
    "README.md",
    "package.json",
    "dist/index.js",
  ].map((path) => ({ path }));
  checkFiles(files, modules);
  assert.throws(() => checkFiles(files.slice(1), modules));
  for (const path of [".env", "dist/old.js", "dist/index.js.map", "dist/tests/harness.js"]) {
    assert.throws(() => checkFiles([...files, { path }], modules));
    assert.throws(() => checkFiles([...files.slice(1), { path }], modules));
  }
});

test("reuse lightweight and annotated tags only at the original commit", () => {
  const commit = "a".repeat(40);
  const object = "b".repeat(40);
  const ref = "refs/tags/" + tag;
  assert.equal(checkTag("", tag, commit), false);
  assert.equal(checkTag(`${commit}\t${ref}`, tag, commit), true);
  assert.equal(checkTag(`${object}\t${ref}\n${commit}\t${ref}^{}`, tag, commit), true);
  assert.throws(() => checkTag(`${object}\t${ref}`, tag, commit), /another commit/);
  assert.throws(() => checkTag(`${commit}\t${ref}\n${object}\t${ref}^{}`, tag, commit), /another commit/);
});

test("an existing GitHub asset must be complete and match the tested tarball", () => {
  const asset = { name: file, digest: "sha256:abc", state: "uploaded" };
  assert.equal(hasAsset({ assets: [] }, file, "abc"), false);
  assert.equal(hasAsset({ assets: [asset] }, file, "abc"), true);
  assert.throws(() => hasAsset({ assets: [asset] }, file, "changed"), /overwrite/);
  assert.throws(() => hasAsset({ assets: [{ ...asset, state: "starter" }] }, file, "abc"), /incomplete/);
});

test("publish only missing npm versions and never roll latest back or accept a conflicting archive", () => {
  const data = { "dist-tags": { latest: "1.2.9" }, versions: {} };
  assert.equal(checkRegistry(data, manifest.version, "sha512-abc"), false);
  data["dist-tags"].latest = manifest.version;
  assert.throws(() => checkRegistry(data, manifest.version, "sha512-abc"), /incomplete/);
  data.versions[manifest.version] = { dist: { integrity: "sha512-abc" } };
  assert.equal(checkRegistry(data, manifest.version, "sha512-abc"), true);
  assert.throws(() => checkRegistry(data, manifest.version, "sha512-changed"), /different bytes/);
  data["dist-tags"].latest = "1.3.0";
  assert.throws(() => checkRegistry(data, manifest.version, "sha512-abc"), /newer npm latest/);
});
