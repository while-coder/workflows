const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { createHash } = require("node:crypto");

function githubApi(endpoint, token, payload, allowMissing = false, method = "PUT") {
  const args = ["api", endpoint];
  if (payload) args.push("--method", method, "--input", "-");
  const result = spawnSync("gh", args, {
    input: payload ? JSON.stringify(payload) : undefined,
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: token },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const status = Number(result.stderr.match(/\(HTTP (\d+)\)/)?.[1]);
    if (allowMissing && status === 404) return null;
    const error = new Error(result.stderr.trim());
    error.status = status;
    throw error;
  }
  return JSON.parse(result.stdout);
}

function compareVersion(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  return Array.from({ length: Math.max(a.length, b.length) }, (_, index) =>
    (a[index] ?? 0) - (b[index] ?? 0)).find((value) => value !== 0) ?? 0;
}

function updateSource(source, info, asset, notes) {
  const apps = source.apps ??= [];
  let app = apps.find((entry) => entry.bundleIdentifier === info.bundleIdentifier);
  const latest = app?.versions?.[0];
  if (latest) {
    const versionOrder = compareVersion(latest.version, info.version);
    const buildOrder = latest.buildVersion ? compareVersion(latest.buildVersion, info.buildVersion) : 0;
    if (versionOrder > 0 || (versionOrder === 0 && buildOrder > 0)) {
      console.log(`Keeping newer source version for ${info.name}.`);
      return false;
    }
  }
  if (!app) {
    app = { bundleIdentifier: info.bundleIdentifier, versions: [] };
    apps.push(app);
  }
  const { version, buildVersion, minOSVersion, ...metadata } = info;
  Object.assign(app, metadata);
  const entry = {
    version, buildVersion,
    date: asset.updated_at,
    localizedDescription: notes,
    downloadURL: asset.browser_download_url,
    size: asset.size,
    ...(minOSVersion ? { minOSVersion } : {}),
  };
  app.versions = [entry, ...(app.versions ?? []).filter((previous) =>
    previous.version !== version || previous.buildVersion !== buildVersion)];
  return true;
}

async function main(api = githubApi) {
  const env = process.env;
  const token = env.STORE_TOKEN;
  if (!token) throw new Error("Configure STORE_TOKEN (for example from BUILD_SETTINGS.STORE_TOKEN) with store Contents read/write access.");
  if (env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${token}`);
  const info = JSON.parse(fs.readFileSync(env.INPUT_APP_INFO, "utf8"));
  for (const key of ["name", "bundleIdentifier", "developerName", "localizedDescription", "version", "buildVersion", ...(!env.INPUT_ICON_PATH ? ["iconURL"] : [])]) {
    if (typeof info[key] !== "string" || !info[key]) throw new Error(`app-info requires a non-empty ${key} string.`);
  }
  for (const key of ["version", "buildVersion"]) {
    if (!/^\d+(\.\d+)*$/.test(info[key])) throw new Error(`app-info ${key} must be a numeric iOS version.`);
  }
  if (info.version !== env.INPUT_VERSION) throw new Error("Source version does not match the release version.");
  const repository = env.INPUT_RELEASE_REPOSITORY;
  const store = env.INPUT_STORE_REPOSITORY;
  const release = api(`repos/${repository}/releases/tags/${encodeURIComponent(env.INPUT_TAG)}`, env.GH_TOKEN);
  const asset = release.assets.find((entry) => entry.name === env.INPUT_ASSET_NAME && entry.state === "uploaded");
  if (!asset) throw new Error(`Release ${env.INPUT_TAG} has no uploaded ${env.INPUT_ASSET_NAME}.`);
  const branch = api(`repos/${store}`, token).default_branch;
  let icon;
  if (env.INPUT_ICON_PATH) {
    if (!/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(info.bundleIdentifier)) throw new Error("Invalid bundleIdentifier for icon path.");
    const bytes = fs.readFileSync(env.INPUT_ICON_PATH);
    if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("icon-path must point to a PNG file.");
    icon = {
      path: `sidestore/${info.bundleIdentifier}.png`,
      content: bytes.toString("base64"),
      sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
    };
    info.iconURL = `https://raw.githubusercontent.com/${store}/${encodeURIComponent(branch)}/${icon.path}`;
  }
  const sourcePath = env.INPUT_SOURCE_PATH || "sidestore.json";
  const endpoint = `repos/${store}/contents/${sourcePath.split("/").map(encodeURIComponent).join("/")}`;
  const notes = env.INPUT_NOTES || release.body || "";
  // Different caller repositories cannot share an Actions concurrency group.
  // Publish the catalog and icon together; retry from the latest branch head
  // if another app publishes first, preserving its files and catalog entry.
  for (let attempt = 0; attempt < 5; attempt++) {
    const head = api(`repos/${store}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, token).object.sha;
    const commit = api(`repos/${store}/git/commits/${head}`, token);
    const existing = api(`${endpoint}?ref=${head}`, token, undefined, true);
    const source = existing ? JSON.parse(Buffer.from(existing.content, "base64").toString("utf8")) : {
      name: `${store.split("/")[0]} Store`,
      identifier: `io.github.${store.replaceAll("/", ".")}`,
      sourceURL: `https://raw.githubusercontent.com/${store}/${branch}/${sourcePath}`,
      apps: [], news: [],
    };
    const original = JSON.stringify(source, null, 2) + "\n";
    if (env.INPUT_SOURCE_URL) source.sourceURL = env.INPUT_SOURCE_URL;
    if (!updateSource(source, info, asset, notes)) return;
    const content = JSON.stringify(source, null, 2) + "\n";
    const existingIcon = icon ? api(`repos/${store}/contents/${icon.path}?ref=${head}`, token, undefined, true) : null;
    const iconChanged = icon && existingIcon?.sha !== icon.sha;
    if (existing && content === original && !iconChanged) {
      console.log("SideStore source is already up to date.");
      return;
    }
    const entries = [{ path: sourcePath, mode: "100644", type: "blob", content }];
    if (iconChanged) {
      const blob = api(`repos/${store}/git/blobs`, token, { content: icon.content, encoding: "base64" }, false, "POST");
      entries.push({ path: icon.path, mode: "100644", type: "blob", sha: blob.sha });
    }
    const tree = api(`repos/${store}/git/trees`, token, { base_tree: commit.tree.sha, tree: entries }, false, "POST");
    const next = api(`repos/${store}/git/commits`, token, {
      message: `Update ${info.name} ${info.version} in SideStore source`,
      tree: tree.sha, parents: [head],
    }, false, "POST");
    try {
      api(`repos/${store}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, token, { sha: next.sha, force: false }, false, "PATCH");
      console.log(`Updated ${store}/${sourcePath} for ${info.name} ${info.version}.`);
      return;
    } catch (error) {
      if (attempt === 4 || ![409, 422].includes(error.status)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}

module.exports = { updateSource, main };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
