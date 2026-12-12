import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const name = "qoder-agent-acp";
const repository = "dream2333/qoder-agent-acp";
const registry = "https://registry.npmjs.org";
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha = /^[0-9a-f]{40}$/;
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const digest = (bytes, algorithm = "sha256") =>
  createHash(algorithm)
    .update(Buffer.from(bytes))
    .digest(algorithm === "sha512" ? "base64" : "hex");
const run = (program, args, options = {}) =>
  execFileSync(program, args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], ...options })?.trim();
const git = (...args) => run("git", args);
const output = (key, value) => {
  console.log(`${key}=${value}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
};

export function compare(a, b) {
  for (const version of [a, b]) assert.match(version, stable, "Expected a stable X.Y.Z version");
  const left = a.split(".").map(BigInt);
  const right = b.split(".").map(BigInt);
  for (const i of [0, 1, 2]) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  return 0;
}

export function planRelease(manifest, lock, previous, event) {
  assert.equal(manifest.name, name);
  assert.equal(lock.name, name);
  assert.equal(lock.packages[""].name, name);
  assert.equal(lock.version, manifest.version, "Update package-lock.json with the package version");
  assert.equal(lock.packages[""].version, manifest.version, "Lockfile root package version differs");
  assert.match(manifest.version, stable);
  if (event === "workflow_dispatch") return { pack: true, publish: false };
  assert.equal(event, "push");
  const change = compare(manifest.version, previous);
  assert(change >= 0, "Refusing a version downgrade");
  return { pack: change > 0, publish: change > 0 };
}

export function checkRegistry(data, version, integrity) {
  const latest = data["dist-tags"].latest;
  assert(compare(version, latest) >= 0, `Refusing to replace newer npm latest ${latest}`);
  const existing = data.versions[version];
  if (!existing) {
    assert.notEqual(latest, version, "npm metadata is incomplete");
    return false;
  }
  assert.equal(existing.dist.integrity, integrity, "npm already contains different bytes for this version");
  assert.equal(latest, version, "This version exists but is not npm latest. Check the dist-tags before retrying.");
  return true;
}

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response;
}

const metadata = async () => (await get(`${registry}/${name}?release=${Date.now()}`)).json();

function checkInstall(spec, version, integrity) {
  const dir = mkdtempSync(join(tmpdir(), "qoder-install-"));
  try {
    run(
      "npm",
      ["install", "--ignore-scripts", "--no-fund", "--no-audit", "--prefer-online", "--registry", registry, spec],
      { cwd: dir, stdio: "inherit" },
    );
    const installed = json(join(dir, "package-lock.json")).packages[`node_modules/${name}`];
    if (installed.version !== version) throw new Error(`npm resolved ${installed.version}, expected ${version}`);
    assert.equal(installed.integrity, integrity, "The installed archive differs from the tested build");
    run(process.execPath, ["scripts/check-cli.mjs", join(dir, "node_modules/.bin")], { stdio: "inherit" });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

export function checkFiles(files, modules) {
  const expected = [
    "LICENSE",
    "README.md",
    "README.en.md",
    "package.json",
    "bin/qoder-agent-acp",
    "bin/claude-agent-acp",
    ...modules.filter((file) => file.endsWith(".ts")).map((file) => "dist/" + file.replace(/\.ts$/, ".js")),
  ];
  assert.equal(files.length, expected.length, "Unexpected or missing package files");
  assert.deepEqual(new Set(files.map((f) => f.path)), new Set(expected), "Unexpected or missing package files");
}

function pack(file, version) {
  const [archive] = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json"]));
  assert.equal(archive.filename, file);
  assert.equal(archive.version, version);
  checkFiles(archive.files, readdirSync("src"));
  const bytes = readFileSync(file);
  assert.equal(archive.integrity, "sha512-" + digest(bytes, "sha512"));
  checkInstall(resolve(file), version, archive.integrity);
  output("file", file);
  output("sha256", digest(bytes));
  output("artifact", `npm-${version}-${process.env.GITHUB_RUN_ATTEMPT ?? "local"}`);
}

function releaseNotes(version, commit, hash) {
  const previous = git("tag", "--merged", commit + "^", "--sort=-version:refname")
    .split("\n")
    .find((tag) => tag.startsWith("v") && stable.test(tag.slice(1)));
  const range = previous ? `${previous}..${commit}` : commit;
  const changes = git("log", "--format=- %s (%h)", range);
  return `## Changes\n\n${changes}\n\n## Install\n\n\`\`\`sh\nnpm install --global ${name}@${version}\n\`\`\`\n\nSHA-256 \`${hash}\`\n`;
}

function getRelease(tag) {
  try {
    return JSON.parse(run("gh", ["release", "view", tag, "--json", "tagName,isDraft,assets"], { stdio: "pipe" }));
  } catch (error) {
    if (error.stderr?.trim() === "release not found") return null;
    throw error;
  }
}

export function checkTag(refs, tag, commit) {
  const ref = `refs/tags/${tag}`;
  const targets = new Map(
    refs
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [target, key] = line.split("\t");
        return [key, target];
      }),
  );
  if (!targets.has(ref)) return false;
  assert.equal(targets.get(ref + "^{}") ?? targets.get(ref), commit, `${tag} points to another commit`);
  return true;
}

export function hasAsset(release, file, hash) {
  const asset = release.assets.find((entry) => entry.name === file);
  if (!asset) return false;
  assert.equal(asset.state, "uploaded", "An incomplete asset needs manual inspection");
  assert.equal(asset.digest, "sha256:" + hash, "Refusing to overwrite a different GitHub release archive");
  return true;
}

function githubRelease({ version, commit, file, hash }) {
  const tag = "v" + version;
  const tagExists = () =>
    checkTag(git("ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`), tag, commit);
  if (!tagExists()) {
    run("gh", [
      "api",
      "--silent",
      "--method",
      "POST",
      `repos/${repository}/git/refs`,
      "-f",
      `ref=refs/tags/${tag}`,
      "-f",
      `sha=${commit}`,
    ]);
    assert(tagExists(), "Could not verify the new tag");
  }

  let release = getRelease(tag);
  if (!release) {
    run(
      "gh",
      [
        "release",
        "create",
        tag,
        "--verify-tag",
        "--draft",
        "--title",
        `Qoder Agent ACP ${version}`,
        "--notes-file",
        "-",
      ],
      { input: releaseNotes(version, commit, hash) },
    );
    release = getRelease(tag);
  }
  assert.equal(release.tagName, tag);
  if (!hasAsset(release, file, hash)) {
    run("gh", ["release", "upload", tag, file]);
    assert(hasAsset(getRelease(tag), file, hash), "GitHub did not return the uploaded package");
  }
  if (release.isDraft) run("gh", ["release", "edit", tag, "--draft=false", "--latest"]);
  assert(!getRelease(tag).isDraft && tagExists(), "Release is not public at the expected commit");
  console.log(`https://github.com/${repository}/releases/tag/${tag}`);
}

// Wait for the public registry and its download cache to agree before testing npm install.
async function verifyPublic({ version, file, hash }) {
  const github = await get(`https://github.com/${repository}/releases/download/v${version}/${file}`);
  assert.equal(digest(await github.arrayBuffer()), hash, "GitHub download mismatch");
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    try {
      const data = await metadata();
      const dist = data.versions[version]?.dist;
      if (data["dist-tags"].latest !== version || !dist) throw new Error(`Waiting for npm latest (${version})`);
      const bytes = await (await get(`${registry}/${name}/-/${file}`)).arrayBuffer();
      assert.equal(digest(bytes), hash, "npm download mismatch");
      assert.equal(dist.integrity, "sha512-" + digest(bytes, "sha512"));
      checkInstall(`${name}@latest`, version, dist.integrity);
      return;
    } catch (error) {
      if (error.code === "ERR_ASSERTION" || Date.now() >= deadline) throw error;
      console.warn(error.message);
      await delay(20_000);
    }
  }
}

async function main(action) {
  const { GITHUB_EVENT_NAME: event, GITHUB_SHA: commit, BEFORE: before, EXPECTED_SHA256: hash } = process.env;
  const manifest = json("package.json");
  const { version } = manifest;
  const file = `${name}-${version}.tgz`;
  assert.equal(manifest.name, name);
  assert.match(version, stable);
  if (action === "plan") {
    let previous;
    if (event === "push") {
      assert.match(before, sha);
      previous = JSON.parse(git("show", before + ":package.json")).version;
    }
    const plan = planRelease(manifest, json("package-lock.json"), previous, event);
    output("pack", plan.pack);
    output("publish", plan.publish);
    return;
  }
  if (action === "pack") return pack(file, version);
  assert.match(hash, /^[a-f0-9]{64}$/);
  if (action === "verify") return verifyPublic({ version, file, hash });

  assert.equal(event, "push");
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  assert.equal(process.env.GITHUB_REF, "refs/heads/master");
  assert.match(commit, sha);
  assert.equal(git("rev-parse", "HEAD"), commit);
  const bytes = readFileSync(file);
  assert.equal(digest(bytes), hash, "Release artifact differs from the tested build");
  const published = checkRegistry(await metadata(), version, "sha512-" + digest(bytes, "sha512"));
  if (action === "github") return githubRelease({ version, commit, file, hash });
  assert.equal(action, "npm");
  if (published) {
    console.log(`${name}@${version} is already published with the expected integrity`);
    return;
  }
  assert(process.env.ACTIONS_ID_TOKEN_REQUEST_URL, "GitHub OIDC is required for npm publish");
  run(
    "npm",
    [
      "publish",
      file,
      "--registry",
      registry,
      "--ignore-scripts",
      "--provenance",
      "--access",
      "public",
      "--tag",
      "latest",
    ],
    { stdio: "inherit" },
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv[2]);
