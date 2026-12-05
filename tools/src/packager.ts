// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { applyPrefs } from "../../static/gecko/pref/pref.ts";
import { BRANDING, PATHS } from "./defines.ts";
import { createManifest, injectXhtmlFromTs } from "./injector.ts";
import {
  copyDirectoryTreeSafely,
  extractZipSafely,
} from "./runtime_archive.ts";
import { exists, Logger, runCommandChecked, safeRemove } from "./utils.ts";

const logger = new Logger("packager");

const BROWSER_XHTML_PATH =
  "browser/chrome/browser/content/browser/browser.xhtml";
const PREFERENCES_XHTML_PATH =
  "browser/chrome/browser/content/browser/preferences/preferences.xhtml";
const ARCHIVE_BROWSER_XHTML_PATH =
  "chrome/browser/content/browser/browser.xhtml";
const ARCHIVE_PREFERENCES_XHTML_PATH =
  "chrome/browser/content/browser/preferences/preferences.xhtml";

/** Built asset directories and the chrome mount each one provides. */
export const PACKAGE_MOUNTS: ReadonlyArray<readonly [string, string]> = [
  ["content", "bridge/loader-features/_dist"],
  ["startup", "bridge/startup/_dist"],
  ["skin", "browser-features/skin"],
  ["resource", "bridge/loader-modules/_dist"],
  ["pages-newtab", "browser-features/pages-newtab/_dist"],
  ["pages-settings", "browser-features/pages-settings/_dist"],
  ["pages-welcome", "browser-features/pages-welcome/_dist"],
  ["pages-notes", "browser-features/pages-notes/_dist"],
  ["pages-modal-child", "browser-features/pages-modal-child/_dist"],
  ["pages-profile-manager", "browser-features/pages-profile-manager/_dist"],
  ["pages-aboutDialog", "browser-features/pages-aboutDialog/_dist"],
];

export function macAppPath(binRootDir: string): string {
  return path.join(
    binRootDir,
    BRANDING.base_name,
    `${BRANDING.display_name}.app`,
  );
}

/** Backup location written by `unpackMacRuntime`. */
export function defaultBrowserArchivePath(appPath: string): string {
  return path.join(
    path.dirname(path.dirname(path.resolve(appPath))),
    "omni-archives-backup",
    "browser-omni.ja",
  );
}

/**
 * Dev launches rewrite the CSP in `browser.xhtml` and `preferences.xhtml`.
 * Restore both from the original archive before the production XHTML
 * injection so the packaged app never retains a localhost dev origin.
 */
export async function restorePristineXhtml(
  archivePath: string,
  resourcesDir: string,
): Promise<void> {
  const preferencesPath = path.join(resourcesDir, PREFERENCES_XHTML_PATH);
  if (!exists(archivePath)) {
    if (
      exists(preferencesPath) &&
      Deno.readTextFileSync(preferencesPath).includes("localhost")
    ) {
      throw new Error(
        `Cannot package: the runtime preferences CSP still trusts localhost and the original archive is missing at ${archivePath}. Reinstall the runtime.`,
      );
    }
    logger.warn(
      `Original browser archive is missing at ${archivePath}; keeping existing XHTML.`,
    );
    return;
  }

  const temp = await Deno.makeTempDir({
    dir: path.dirname(resourcesDir),
    prefix: ".xhtml-restore-",
  });
  try {
    await extractZipSafely(archivePath, temp);
    for (
      const [archiveRelative, bundleRelative] of [
        [ARCHIVE_BROWSER_XHTML_PATH, BROWSER_XHTML_PATH],
        [ARCHIVE_PREFERENCES_XHTML_PATH, PREFERENCES_XHTML_PATH],
      ]
    ) {
      const source = path.join(temp, archiveRelative);
      if (!exists(source)) {
        throw new Error(`Runtime archive is missing ${archiveRelative}.`);
      }
      await Deno.copyFile(source, path.join(resourcesDir, bundleRelative));
    }
  } finally {
    safeRemove(temp);
  }
}

export interface PackageMacAppOptions {
  /** Installed, unpacked and patched dev Runtime app. */
  appPath: string;
  /** Destination `.app`; replaced atomically enough for local packaging. */
  outputPath: string;
  projectRoot?: string;
  buildid2Path?: string;
  /** Original `browser/omni.ja` kept by the unpack step. */
  browserArchivePath?: string;
  /** Ad-hoc sign the result (default true). */
  sign?: boolean;
}

export interface PackageMacAppResult {
  appPath: string;
  resourcesDir: string;
  signed: boolean;
}

/**
 * Assemble a self-contained `.app` from the patched Runtime bundle and the
 * production build. Unlike the dev Runtime, the packaged app contains real
 * files (no `noraneko-devdir` symlinks), trusts no dev HTTP origin, and has
 * the preference overrides written into its own defaults.
 */
export async function packageMacApp(
  options: PackageMacAppOptions,
): Promise<PackageMacAppResult> {
  if (Deno.build.os !== "darwin") {
    throw new Error("macOS packaging requires a macOS host.");
  }
  const projectRoot = options.projectRoot ?? PATHS.root;
  const sourceApp = path.resolve(options.appPath);
  const outputApp = path.resolve(options.outputPath);

  if (!exists(sourceApp)) {
    throw new Error(`Runtime app is missing: ${sourceApp}`);
  }
  if (sourceApp === outputApp) {
    throw new Error("Package output must differ from the Runtime app.");
  }

  safeRemove(outputApp);
  await Deno.mkdir(path.dirname(outputApp), { recursive: true });
  const copy = runCommandChecked("ditto", [sourceApp, outputApp]);
  if (!copy.success) {
    throw new Error(`ditto failed to copy ${sourceApp}: ${copy.stderr}`);
  }

  const resourcesDir = path.join(outputApp, "Contents", "Resources");
  if (
    exists(path.join(resourcesDir, "omni.ja")) ||
    exists(path.join(resourcesDir, "browser", "omni.ja"))
  ) {
    throw new Error(
      "Runtime archives are still packaged; run the unpack step before packaging.",
    );
  }

  stripDevMounts(resourcesDir);
  await restorePristineXhtml(
    options.browserArchivePath ?? defaultBrowserArchivePath(sourceApp),
    resourcesDir,
  );

  const noranekoDir = path.join(resourcesDir, "noraneko");
  await copyProductionAssets(projectRoot, noranekoDir);
  createManifest("production", noranekoDir);
  registerPackagedManifest(resourcesDir);
  await copyBuildId(
    options.buildid2Path ?? PATHS.buildid2,
    path.join(resourcesDir, "browser", "buildid2"),
  );

  await injectXhtmlFromTs({
    binDir: resourcesDir,
    allowBrowserHttpLoader: false,
    devPages: false,
    isCI: false,
  });
  applyPrefs(resourcesDir);

  assertNoSymlinks(outputApp);
  const cleaned = runCommandChecked("xattr", ["-cr", outputApp]);
  if (!cleaned.success) {
    throw new Error(`xattr failed on ${outputApp}: ${cleaned.stderr}`);
  }

  let signed = false;
  if (options.sign ?? true) {
    const sign = runCommandChecked("codesign", [
      "--force",
      "--deep",
      "--sign",
      "-",
      outputApp,
    ]);
    if (!sign.success) {
      throw new Error(`Ad-hoc codesign failed: ${sign.stderr}`);
    }
    const verify = runCommandChecked("codesign", [
      "--verify",
      "--deep",
      "--strict",
      "--verbose=2",
      outputApp,
    ]);
    if (!verify.success) {
      throw new Error(`codesign verification failed: ${verify.stderr}`);
    }
    signed = true;
  }

  logger.success(`Packaged ${outputApp}`);
  return { appPath: outputApp, resourcesDir, signed };
}

/**
 * Remove the dev mount directory and its chrome.manifest entry so the
 * packaged app never resolves `chrome://noraneko*` to a worktree path.
 */
export function stripDevMounts(resourcesDir: string): void {
  safeRemove(path.join(resourcesDir, "noraneko-devdir"));
  const manifestPath = path.join(resourcesDir, "chrome.manifest");
  if (!exists(manifestPath)) {
    throw new Error(`Runtime chrome.manifest is missing: ${manifestPath}`);
  }
  const lines = Deno.readTextFileSync(manifestPath).split(/\r?\n/);
  const kept = lines.filter((line) =>
    !/^manifest\s+(noraneko-devdir|noraneko)\//.test(line.trim())
  );
  while (kept.length > 0 && kept.at(-1)?.trim() === "") kept.pop();
  if (kept.length === 0) {
    throw new Error(`Runtime chrome.manifest is empty: ${manifestPath}`);
  }
  Deno.writeTextFileSync(manifestPath, `${kept.join("\n")}\n`);
}

/** Register the packaged `noraneko/noraneko.manifest` exactly once. */
export function registerPackagedManifest(resourcesDir: string): void {
  const manifestPath = path.join(resourcesDir, "chrome.manifest");
  const entry = "manifest noraneko/noraneko.manifest";
  const lines = Deno.readTextFileSync(manifestPath).split(/\r?\n/);
  if (lines.includes(entry)) return;
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
  Deno.writeTextFileSync(manifestPath, `${lines.join("\n")}\n${entry}\n`);
}

/** Copy each built mount into the app as real files (no worktree symlinks). */
export async function copyProductionAssets(
  projectRoot: string,
  noranekoDir: string,
): Promise<void> {
  await Deno.mkdir(noranekoDir, { recursive: true });
  for (const [subdir, relativeSource] of PACKAGE_MOUNTS) {
    const source = path.join(projectRoot, relativeSource);
    if (!exists(source)) {
      throw new Error(
        `Production asset directory is missing: ${source}. Run 'deno task feles-build build --phase before-mach' first.`,
      );
    }
    await copyDirectoryTreeSafely(source, path.join(noranekoDir, subdir));
  }
}

async function copyBuildId(source: string, destination: string): Promise<void> {
  if (!exists(source)) {
    logger.warn(
      `buildid2 is missing at ${source}; packaged app keeps no build id.`,
    );
    return;
  }
  await Deno.mkdir(path.dirname(destination), { recursive: true });
  await Deno.copyFile(source, destination);
}

function assertNoSymlinks(root: string): void {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    for (const entry of Deno.readDirSync(current)) {
      const full = path.join(current, entry.name);
      const info = Deno.lstatSync(full);
      if (info.isSymlink) {
        throw new Error(`Packaged app contains a symlink: ${full}`);
      }
      if (info.isDirectory) pending.push(full);
    }
  }
}
