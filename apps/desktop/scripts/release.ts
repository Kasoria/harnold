// Desktop release for the app's auto update (GitHub Releases, latest.json). Runs in .github/workflows/desktop-release.yml.
//   node scripts/release.ts version <x.y.z>                        sets the version in package.json, tauri.conf.json, Cargo.toml
//   node scripts/release.ts build <x.y.z>                          builds this platform (macOS: signed + notarized, Windows: NSIS installer)
//                                                                  into src-tauri/target/release/bundle/release/ incl. a platform-*.json
//   node scripts/release.ts publish <x.y.z> "Notes" <folder> …     merges the platforms into latest.json and creates the GitHub release
// Build needs the updater key (TAURI_SIGNING_PRIVATE_KEY or ~/.tauri/harnold.key), publish an authenticated gh.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { signingIdentity } from "./signing.ts";

const releaseRepository = "Kasoria/harnold";
const desktopDirectory = path.resolve(import.meta.dirname, "..");
const tauriDirectory = path.join(desktopDirectory, "src-tauri");
const bundleDirectory = path.join(tauriDirectory, "target/release/bundle");
const isWindows = process.platform === "win32";

/** What one platform build contributes to the release. */
type PlatformBuild = { platformKey: string; updateFile: string; signature: string; files: string[] };

const [command, version, ...restArguments] = process.argv.slice(2);
if (!["version", "build", "publish"].includes(command) || !version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('Usage: node scripts/release.ts version|build <x.y.z>  ·  node scripts/release.ts publish <x.y.z> "Notes" <folder> …');
  process.exit(1);
}

function run(executable: string, args: string[], extraEnvironment: Record<string, string> = {}) {
  console.log(`> ${executable} ${args.join(" ")}`);
  // Windows: npm/npx are .cmd files and start only through the shell; arguments with spaces are quoted for it.
  const commandArguments = isWindows ? args.map((argument) => (/\s/.test(argument) ? `"${argument}"` : argument)) : args;
  execFileSync(executable, commandArguments, { cwd: desktopDirectory, stdio: "inherit", env: { ...process.env, ...extraEnvironment }, shell: isWindows });
}

/** Extra Tauri config as a file: a JSON argument would not survive the Windows shell's quoting. */
function tauriConfigFile(extraConfig: object): string {
  const configPath = path.join(os.tmpdir(), `harnold-release-config-${process.pid}.json`);
  fs.writeFileSync(configPath, JSON.stringify(extraConfig));
  return configPath;
}

function setVersions() {
  const tauriConfigPath = path.join(tauriDirectory, "tauri.conf.json");
  const tauriConfig = JSON.parse(fs.readFileSync(tauriConfigPath, "utf8"));
  tauriConfig.version = version;
  fs.writeFileSync(tauriConfigPath, `${JSON.stringify(tauriConfig, null, 2)}\n`);

  const packagePath = path.join(desktopDirectory, "package.json");
  const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  packageJson.version = version;
  fs.writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);

  const cargoPath = path.join(tauriDirectory, "Cargo.toml");
  fs.writeFileSync(cargoPath, fs.readFileSync(cargoPath, "utf8").replace(/^version = ".*"$/m, `version = "${version}"`));

  // Cargo would update its lock file on the next build; set here, so the version commit works without a Rust build.
  const cargoLockPath = path.join(tauriDirectory, "Cargo.lock");
  fs.writeFileSync(cargoLockPath, fs.readFileSync(cargoLockPath, "utf8").replace(/(name = "harnold-desktop"\nversion = ")[^"]*"/, `$1${version}"`));
}

function signingEnvironment(): Record<string, string> {
  if (process.env.TAURI_SIGNING_PRIVATE_KEY) return {};
  const keyPath = path.join(os.homedir(), ".tauri/harnold.key");
  if (!fs.existsSync(keyPath)) throw new Error(`Updater key missing: ${keyPath} (or set TAURI_SIGNING_PRIVATE_KEY)`);
  return { TAURI_SIGNING_PRIVATE_KEY: fs.readFileSync(keyPath, "utf8"), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "" };
}

/** Notarisierung: Tauri braucht APPLE_API_KEY (Key-ID), APPLE_API_ISSUER und APPLE_API_KEY_PATH (Pfad zur .p8).
 *  Quelle: Env-Variablen oder ~/.tauri/harnold-notary.env (je Zeile KEY=VALUE). Tauri notarisiert und stapelt
 *  die App dann selbst, bevor DMG und Updater-Archiv gebaut werden. */
function notarizationEnvironment(): Record<string, string> {
  const names = ["APPLE_API_KEY", "APPLE_API_ISSUER", "APPLE_API_KEY_PATH"] as const;
  const environment: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) environment[name] = value;
  }
  const filePath = path.join(os.homedir(), ".tauri/harnold-notary.env");
  if (names.some((name) => !environment[name]) && fs.existsSync(filePath)) {
    for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
      const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
      if (match && names.includes(match[1] as (typeof names)[number]) && !environment[match[1]]) {
        environment[match[1]] = match[2];
      }
    }
  }
  return environment;
}

/** macOS: signed (fixed identity, otherwise TCC forgets folder access after each update) and notarized. */
function buildMac(releaseDirectory: string): PlatformBuild {
  const architecture = process.arch === "arm64" ? "aarch64" : "x86_64";
  const identity = signingIdentity();
  if (identity) console.log(`> Signatur: ${identity}`);
  else console.warn("! Keine Signatur-Identität gefunden – macOS fragt nach jedem Update erneut nach Ordner-Zugriffen.");
  const notarizationEnvironmentVariables = notarizationEnvironment();
  const notarized = ["APPLE_API_KEY", "APPLE_API_ISSUER", "APPLE_API_KEY_PATH"].every((name) => notarizationEnvironmentVariables[name]);
  if (notarized) console.log("> Notarisierung: aktiv (App Store Connect API)");
  else console.warn("! Keine Notarisierungs-Zugangsdaten – App wird nur signiert, nicht notarisiert (Gatekeeper-Warnung für andere Nutzer).");
  run(
    "npx",
    ["tauri", "build", "--config", tauriConfigFile({ bundle: { createUpdaterArtifacts: true, ...(identity ? { macOS: { signingIdentity: identity } } : {}) } })],
    { CI: "true", ...signingEnvironment(), ...notarizationEnvironmentVariables },
  );
  const updateArchive = path.join(bundleDirectory, "macos/Harnold.app.tar.gz");
  const archiveName = `Harnold_${version}_${architecture}.app.tar.gz`;
  fs.copyFileSync(updateArchive, path.join(releaseDirectory, archiveName));
  const diskImageName = `Harnold_${version}_${architecture}.dmg`;
  fs.copyFileSync(path.join(bundleDirectory, "dmg", diskImageName), path.join(releaseDirectory, diskImageName));
  return { platformKey: `darwin-${architecture}`, updateFile: archiveName, signature: fs.readFileSync(`${updateArchive}.sig`, "utf8").trim(), files: [archiveName, diskImageName] };
}

/** Windows: NSIS installer (per user, no admin rights), unsigned. The updater runs the same installer. */
function buildWindows(releaseDirectory: string): PlatformBuild {
  const architecture = process.arch === "arm64" ? "aarch64" : "x86_64";
  const installerArchitecture = process.arch === "arm64" ? "arm64" : "x64";
  run("npx", ["tauri", "build", "--config", tauriConfigFile({ bundle: { createUpdaterArtifacts: true } })], { CI: "true", ...signingEnvironment() });
  const installerName = `Harnold_${version}_${installerArchitecture}-setup.exe`;
  const installerPath = path.join(bundleDirectory, "nsis", installerName);
  fs.copyFileSync(installerPath, path.join(releaseDirectory, installerName));
  return { platformKey: `windows-${architecture}`, updateFile: installerName, signature: fs.readFileSync(`${installerPath}.sig`, "utf8").trim(), files: [installerName] };
}

function build() {
  setVersions();
  run("npm", ["run", "prepare-bundle"]);
  const releaseDirectory = path.join(bundleDirectory, "release");
  fs.rmSync(releaseDirectory, { recursive: true, force: true });
  fs.mkdirSync(releaseDirectory, { recursive: true });
  const platformBuild = isWindows ? buildWindows(releaseDirectory) : buildMac(releaseDirectory);
  fs.writeFileSync(path.join(releaseDirectory, `platform-${platformBuild.platformKey}.json`), `${JSON.stringify(platformBuild, null, 2)}\n`);
  console.log(`Release files: ${releaseDirectory}`);
}

/** All platform folders → latest.json + one GitHub release with every file. */
function publish(releaseNotes: string, platformFolders: string[]) {
  const platformBuilds = platformFolders.flatMap((folder) =>
    fs
      .readdirSync(folder)
      .filter((fileName) => /^platform-.+\.json$/.test(fileName))
      .map((fileName) => ({ folder, build: JSON.parse(fs.readFileSync(path.join(folder, fileName), "utf8")) as PlatformBuild })),
  );
  if (!platformBuilds.length) throw new Error("Keine Plattform-Builds gefunden");
  const updateManifest = {
    version,
    notes: releaseNotes,
    pub_date: new Date().toISOString(),
    platforms: Object.fromEntries(
      platformBuilds.map(({ build }) => [build.platformKey, { signature: build.signature, url: `https://github.com/${releaseRepository}/releases/download/v${version}/${build.updateFile}` }]),
    ),
  };
  // The asset has to be called latest.json: that is the updater's endpoint (tauri.conf.json).
  const latestPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "harnold-release-")), "latest.json");
  fs.writeFileSync(latestPath, `${JSON.stringify(updateManifest, null, 2)}\n`);
  const releaseFiles = [...platformBuilds.flatMap(({ folder, build }) => build.files.map((fileName) => path.join(folder, fileName))), latestPath];
  console.log(`Plattformen: ${platformBuilds.map(({ build }) => build.platformKey).join(", ")}`);
  run("gh", ["release", "create", `v${version}`, ...releaseFiles, "--repo", releaseRepository, "--title", `Harnold ${version}`, "--notes", releaseNotes || `Harnold ${version}`]);
}

if (command === "version") setVersions();
else if (command === "build") build();
else publish(restArguments[0] ?? "", restArguments.slice(1));
