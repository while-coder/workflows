# workflows

Shared GitHub Actions workflows and composite actions for while-coder projects.

Call reusable workflows from project repositories with `uses: while-coder/workflows/.github/workflows/<name>.yml@main`.

Call composite actions with `uses: while-coder/workflows/.github/actions/<name>@main`.

## Actions

- `resolve-release-info`: resolve tag, version, and release notes from `package.json` and `CHANGELOG.md`.
- `recreate-github-release`: delete an existing GitHub Release for a tag, then optionally create a fresh release without deleting the tag.
- `setup-pnpm`: set up the shared Node 24 and pnpm 10.33.0 release toolchain.
- `rename-tauri-assets`: rename Tauri desktop release assets to consistent OS/architecture names.
- `generate-tauri-updater-manifest`: generate and publish Tauri updater manifests.

`tauri-desktop-release.yml` centrally defines the release toolchain and platforms: Node 24, pnpm 10.33.0, macOS 26 universal, Ubuntu 24.04 x64, Windows x64, and Windows ARM64. If a caller contains `scripts/mac-import-signing-cert.sh`, the macOS job runs it automatically before the Tauri build.

Android and iOS toolchain versions are also fixed here instead of being overridden by callers. When the Tauri `productName` differs from the public asset prefix, pass `source-product-name` to `tauri-updater-manifest.yml`.

## Docker / GHCR

`docker-ghcr-release.yml` builds an image in the caller repository and pushes version and `latest` tags to GHCR. The default image name is `ghcr.io/<caller-owner>/<caller-repository>`, normalized to lowercase. It uses the caller's `GITHUB_TOKEN`; no Docker Hub account or extra secret is needed.

```yaml
jobs:
  docker:
    permissions:
      contents: write
      packages: write
    uses: while-coder/workflows/.github/workflows/docker-ghcr-release.yml@main
    with:
      version: '1.2.3'
      context: apps/server/dist
      dockerfile: apps/server/Dockerfile
      setup-pnpm: true
      build-command: pnpm build:server
      release-tag: v1.2.3
      archive-name: server.tar
```

Inputs:

| Input | Default | Purpose |
| --- | --- | --- |
| `version` | Required | Image version tag, normally without the release's `v` prefix. |
| `image-name` | Caller repository | Image path without `ghcr.io/`, for example `while-coder/my-server`. |
| `context` | `.` | Docker build context relative to the caller repository root. |
| `dockerfile` | `Dockerfile` | Dockerfile path relative to the caller repository root. |
| `setup-pnpm` | `false` | Set up shared Node/pnpm versions and install dependencies. |
| `build-command` | Empty | Command to run before building the image, from the repository root. |
| `release-tag` | Empty | Upload a Docker archive to this existing Release; omitted means no archive. |
| `release-repository` | Caller repository | Repository receiving the archive, for example `while-coder/public-releases`. |
| `archive-name` | `docker-image.tar` | Archive filename; includes both version and `latest` tags. |

For projects that only need `docker build`, omit `setup-pnpm` and `build-command`. If uploading an archive, make the caller job depend on its release-creation job. Allow `packages: write` and `contents: write` in the caller as shown above; a called workflow cannot raise the caller's token permissions.

For cross-repository Release uploads, set `release-repository` and pass `secrets: { PUBLIC_RELEASE_TOKEN: "${{ secrets.PUBLIC_RELEASE_TOKEN }}" }` on the calling job (or use `secrets: inherit`). The token must have write access to Releases in the target repository. GHCR authentication continues to use the caller's `GITHUB_TOKEN`; this optional token is used only for the Release attachment.

After the first publish, set the package visibility to **Public** in GitHub Packages to allow anonymous pulls. A public source repository does not automatically make a new container package public. Existing packages must grant the caller repository Actions write access. The workflow adds the OCI source label to associate the image with the caller repository.

Publishing the finished image to GHCR does not change the registry used by the Dockerfile's `FROM` image. The workflow currently builds for the Ubuntu runner's native architecture (Linux amd64).

## Secrets

Reusable workflow code lives here, but secrets are resolved from the caller repository when a project uses `secrets: inherit`.

Set one `BUILD_SIGNING_JSON` Actions secret in each caller repository (or use an organization secret):

```json
{
  "ANDROID_KEYSTORE_BASE64": "base64-encoded existing release keystore",
  "ANDROID_KEYSTORE_PASSWORD": "keystore password",
  "ANDROID_KEY_ALIAS": "key alias",
  "ANDROID_KEY_PASSWORD": "key password",
  "TAURI_SIGNING_PRIVATE_KEY": "existing Tauri updater private key",
  "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": ""
}
```

Keep `secrets: inherit` on the caller's Android and desktop workflow jobs; no other caller changes are needed. Store this JSON as a **Secret**, not a repository variable or a committed file. Use the existing keystore and private key so updates remain compatible with installed apps.

Both workflows prefer each non-empty JSON field, then fall back to the same-named individual secret. Existing individual secrets continue to work without `BUILD_SIGNING_JSON`; fields unrelated to the target platform may be omitted. Android requires all four Android fields and skips its build if signing configuration is incomplete. The Tauri private-key password is optional for an unencrypted key.

The JSON must be valid and smaller than GitHub's 48 KB per-secret limit. Escape embedded newlines as `\n`, quotes as `\"`, and backslashes as `\\` in JSON string values. Invalid JSON fails workflow evaluation. Signing fields are explicitly masked before use because automatic masking of fields inside a JSON secret is not guaranteed.

GitHub does not allow reading saved secret values back. Keep your original values in a secure password manager when assembling or updating the JSON. Once migrated successfully, the corresponding individual secrets can be removed. Other secrets such as `PUBLIC_RELEASE_TOKEN`, `APPLE_CERTIFICATE`, and `BUILD_ENV_SECRETS` remain separate.

Do not rely on secrets stored only in this `workflows` repository for caller repositories. GitHub does not expose the called workflow repository's secrets to callers.

## Private Repository Access

This repository can be private, but GitHub Actions access must be enabled from the repository settings:

`Settings -> Actions -> General -> Access -> Accessible from repositories owned by while-coder`

After that, private repositories owned by `while-coder` can call these workflows and actions.

## SideStore source publishing

`update-sidestore` merges one released iOS app into a shared source repository. The store repository holds the JSON catalog and app icons; IPA files stay in each project's GitHub Release. Run this action after IPA upload, with Node 24 and `gh` available (GitHub-hosted Ubuntu runners provide `gh`).

Each project generates an app metadata JSON file from its own source configuration:

```json
{
  "name": "My App",
  "bundleIdentifier": "com.example.myapp",
  "developerName": "My Name",
  "localizedDescription": "My app description.",
  "iconURL": "https://example.com/icon.png",
  "version": "1.0.0",
  "buildVersion": "1",
  "minOSVersion": "14.0",
  "appPermissions": { "entitlements": [], "privacy": {} }
}
```

`version` and `buildVersion` must be numeric iOS versions matching the build configuration. Declare the app's actual entitlements and privacy permissions. The action does not download or inspect the IPA.

```yaml
- uses: actions/setup-node@v5
  with:
    node-version: 24
- name: Generate app metadata
  run: node path/to/project-sidestore-info.cjs > "$RUNNER_TEMP/app-info.json"
- uses: while-coder/workflows/.github/actions/update-sidestore@main
  with:
    app-info: ${{ runner.temp }}/app-info.json
    icon-path: path/to/icon.png
    asset-name: MyApp_1.0.0_ios_unsigned.ipa
    tag: v1.0.0
    version: 1.0.0
    store-repository: while-coder/store
    source-url: https://while-coder.github.io/store/sidestore.json
  env:
    GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    STORE_TOKEN: ${{ fromJSON(secrets.BUILD_SETTINGS || '{}').STORE_TOKEN }}
```

The default release repository is the caller repository; override `release-repository` for external Releases. `GH_TOKEN` must be able to read that Release. `STORE_TOKEN` needs Contents read/write permission on the store repository and is explicitly masked before use. Keep `BUILD_SETTINGS` in Actions secrets, not variables. The action needs no workflow write permission.

Optional inputs: `icon-path` (local PNG), `source-path` (default `sidestore.json`), `source-url` (public catalog URL), and `notes` (default Release body). With `icon-path`, the icon is stored at `sidestore/<bundleIdentifier>.png` and the app's `iconURL` is set to its Raw URL in the store repository. In this mode, app-info may omit `iconURL`; otherwise, the supplied `iconURL` is used. The store's default branch is discovered automatically. When `source-url` is set, it updates `sourceURL` in both new and existing catalogs. Otherwise, new sources use a Raw URL and existing source settings are preserved. For GitHub Pages, enable publishing in the store repository and serve the catalog at the configured URL.

Apps are matched by `bundleIdentifier`. App metadata is refreshed, other apps and older versions are retained, identical reruns do not write, and older version/build runs cannot replace the latest entry or icon. Catalog and icon changes are published in one commit using the Git Database API. For updates from different project repositories, non-fast-forward writes are retried up to five attempts against the latest branch head. Actions concurrency groups are scoped to each caller repository and cannot serialize all store updates on their own.
