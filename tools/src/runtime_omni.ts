// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { BRANDING } from "./defines.ts";
import { extractZipSafely } from "./runtime_archive.ts";
import { exists, Logger, safeRemove } from "./utils.ts";

const logger = new Logger("runtime-omni");

const BROWSER_XHTML = "browser/chrome/browser/content/browser/browser.xhtml";
const BROWSER_GLUE = "moz-src/browser/components/BrowserGlue.sys.mjs";

export interface UnpackMacRuntimeOptions {
  /** Override the bundle Resources directory (tests). */
  resourcesDir?: string;
  /** Where the original archives are preserved (default: `<binRoot>/omni-archives-backup`). */
  backupRoot?: string;
}

export interface UnpackMacRuntimeResult {
  status: "already" | "unpacked";
  resourcesDir: string;
  archives: string[];
  backups: string[];
}

/** `…/Floorp.app/Contents/Resources` inside the installed runtime tree. */
export function macRuntimeResourcesDir(binRootDir: string): string {
  return path.join(
    binRootDir,
    BRANDING.base_name,
    `${BRANDING.display_name}.app`,
    "Contents",
    "Resources",
  );
}

/**
 * Mozilla ships a packaged macOS Runtime with its UI inside `omni.ja`
 * archives. The Patcher, the XHTML injector and the dev mount layout all use
 * loose files, so a fresh artifact cannot be built until both archives are
 * unpacked. Archives are preserved outside the bundle so the next run is a
 * no-op and so a failed unpack can be recovered by hand.
 */
export async function unpackMacRuntime(
  binRootDir: string,
  options: UnpackMacRuntimeOptions = {},
): Promise<UnpackMacRuntimeResult> {
  const resourcesDir = options.resourcesDir ??
    macRuntimeResourcesDir(binRootDir);

  if (!exists(resourcesDir)) {
    throw new Error(`Runtime Resources directory is missing: ${resourcesDir}`);
  }

  const pending = [
    {
      archive: path.join(resourcesDir, "omni.ja"),
      backupName: "omni.ja",
      target: resourcesDir,
    },
    {
      archive: path.join(resourcesDir, "browser", "omni.ja"),
      backupName: "browser-omni.ja",
      target: path.join(resourcesDir, "browser"),
    },
  ].filter(({ archive }) => exists(archive));

  if (pending.length === 0) {
    assertUnpacked(resourcesDir);
    return {
      status: "already",
      resourcesDir,
      archives: [],
      backups: [],
    };
  }

  const backupRoot = options.backupRoot ??
    path.join(binRootDir, "omni-archives-backup");
  await Deno.mkdir(backupRoot, { recursive: true });

  const tempRoot = await Deno.makeTempDir({
    dir: path.dirname(resourcesDir),
    prefix: ".omni-unpack-",
  });
  const extracted: Array<{ temp: string; target: string }> = [];
  const backups: string[] = [];

  try {
    for (const { archive, target } of pending) {
      const temp = path.join(tempRoot, crypto.randomUUID());
      await Deno.mkdir(temp);
      await extractZipSafely(archive, temp);
      extracted.push({ temp, target });
    }

    for (const { archive, backupName } of pending) {
      const backup = reserveBackupPath(backupRoot, backupName);
      await Deno.rename(archive, backup);
      backups.push(backup);
    }

    for (const { temp, target } of extracted) {
      await mergeDirectory(temp, target);
    }
  } finally {
    safeRemove(tempRoot);
  }

  assertUnpacked(resourcesDir);
  logger.success(
    `Unpacked macOS Runtime archives into ${resourcesDir} (originals: ${
      backups.join(", ")
    }).`,
  );
  return {
    status: "unpacked",
    resourcesDir,
    archives: pending.map(({ archive }) => archive),
    backups,
  };
}

function assertUnpacked(resourcesDir: string): void {
  const missing = [BROWSER_XHTML, BROWSER_GLUE].filter((relative) =>
    !exists(path.join(resourcesDir, relative))
  );
  if (missing.length > 0) {
    throw new Error(
      `Runtime at ${resourcesDir} is neither packaged nor fully unpacked ` +
        `(missing ${missing.join(", ")}). Reinstall the Runtime and retry.`,
    );
  }
}

function reserveBackupPath(directory: string, name: string): string {
  let candidate = path.join(directory, name);
  for (let index = 1; exists(candidate); index++) {
    candidate = path.join(directory, `${name}.${index}`);
  }
  return candidate;
}

/**
 * Move a freshly extracted archive tree into the bundle without copying file
 * contents. New top-level directories are renamed wholesale; a directory that
 * already exists (the `browser` app directory) is merged recursively. An
 * existing file is never overwritten because the source archive is the
 * pristine Runtime, not a patched tree.
 */
async function mergeDirectory(
  source: string,
  destination: string,
): Promise<void> {
  await Deno.mkdir(destination, { recursive: true });
  for await (const entry of Deno.readDir(source)) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    const info = await Deno.lstat(sourcePath);
    if (
      info.isSymlink ||
      (!info.isDirectory && !info.isFile) ||
      info.isBlockDevice === true ||
      info.isCharDevice === true ||
      info.isFifo === true ||
      info.isSocket === true
    ) {
      throw new Error(`Refusing to unpack special entry: ${entry.name}`);
    }
    if (info.isDirectory) {
      if (exists(destinationPath)) {
        const destinationInfo = await Deno.lstat(destinationPath);
        if (!destinationInfo.isDirectory || destinationInfo.isSymlink) {
          throw new Error(
            `Runtime unpack destination is not a real directory: ${destinationPath}`,
          );
        }
        await mergeDirectory(sourcePath, destinationPath);
      } else {
        await Deno.rename(sourcePath, destinationPath);
      }
      continue;
    }
    if (exists(destinationPath)) {
      throw new Error(
        `Refusing to overwrite existing Runtime file: ${destinationPath}`,
      );
    }
    await Deno.rename(sourcePath, destinationPath);
  }
}
