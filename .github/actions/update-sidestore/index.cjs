const { spawnSync } = require("node:child_process");
const fs = require("node:fs");

function githubApi(endpoint, token, payload, allowMissing = false) {
  const args = ["api", endpoint];
  if (payload) args.push("--method", "PUT", "--input", "-");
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
      return;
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
}

async function main(api = githubApi) {
  const env = process.env;
  const token = env.STORE_TOKEN;
  if (!token) throw new Error("Configure STORE_TOKEN (for example from BUILD_SETTINGS.STORE_TOKEN) with store Contents read/write access.");
  if (env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${token}`);
  const info = JSON.parse(fs.readFileSync(env.INPUT_APP_INFO, "utf8"));
  for (const key of ["name", "bundleIdentifier", "developerName", "localizedDescription", "iconURL", "version", "buildVersion"]) {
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
  const sourcePath = env.INPUT_SOURCE_PATH || "sidestore.json";
  const endpoint = `repos/${store}/contents/${sourcePath.split("/").map(encodeURIComponent).join("/")}`;
  const notes = env.INPUT_NOTES || release.body || "";
  // Different caller repositories cannot share an Actions concurrency group.
  // On a SHA conflict, re-read the source and merge again so other apps survive.
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = api(`${endpoint}?ref=${encodeURIComponent(branch)}`, token, undefined, true);
    const source = existing ? JSON.parse(Buffer.from(existing.content, "base64").toString("utf8")) : {
      name: `${store.split("/")[0]} Store`,
      identifier: `io.github.${store.replaceAll("/", ".")}`,
      sourceURL: `https://raw.githubusercontent.com/${store}/${branch}/${sourcePath}`,
      apps: [], news: [],
    };
    const original = JSON.stringify(source, null, 2) + "\n";
    if (env.INPUT_SOURCE_URL) source.sourceURL = env.INPUT_SOURCE_URL;
    updateSource(source, info, asset, notes);
    const content = JSON.stringify(source, null, 2) + "\n";
    if (existing && content === original) {
      console.log("SideStore source is already up to date.");
      return;
    }
    try {
      api(endpoint, token, {
        message: `Update ${info.name} ${info.version} in SideStore source`,
        branch,
        content: Buffer.from(content).toString("base64"),
        ...(existing ? { sha: existing.sha } : {}),
      });
      console.log(`Updated ${store}/${sourcePath} for ${info.name} ${info.version}.`);
      return;
    } catch (error) {
      if (attempt === 4 || (error.status !== 409 && !(error.status === 422 && !existing))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}

module.exports = { updateSource, main };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
