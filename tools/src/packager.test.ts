// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import * as path from "@std/path";
import { strToU8, zipSync } from "fflate";
import {
  copyProductionAssets,
  defaultBrowserArchivePath,
  macAppPath,
  PACKAGE_MOUNTS,
  registerPackagedManifest,
  restorePristineXhtml,
  stripDevMounts,
} from "./packager.ts";
import { exists } from "./utils.ts";

Deno.test("stripDevMounts removes the dev mount and its manifest entry", async () => {
  const root = await Deno.makeTempDir({ prefix: "floorp-package-test-" });
  try {
    const resources = path.join(root, "Resources");
    await Deno.mkdir(path.join(resources, "noraneko-devdir"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      path.join(resources, "noraneko-devdir", "noraneko.manifest"),
      "content noraneko content/\n",
    );
    await Deno.writeTextFile(
      path.join(resources, "chrome.manifest"),
      [
        "manifest chrome/chrome.manifest",
        "manifest components/components.manifest",
        "manifest noraneko-devdir/noraneko.manifest",
        "",
      ].join("\n"),
    );

    stripDevMounts(resources);

    assertEquals(
      exists(path.join(resources, "noraneko-devdir")),
      false,
    );
    assertEquals(
      await Deno.readTextFile(path.join(resources, "chrome.manifest")),
      [
        "manifest chrome/chrome.manifest",
        "manifest components/components.manifest",
        "",
      ].join("\n"),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("stripDevMounts rejects a runtime without chrome.manifest", async () => {
  const root = await Deno.makeTempDir({ prefix: "floorp-package-test-" });
  try {
    assertThrows(
      () => stripDevMounts(root),
      Error,
      "Runtime chrome.manifest is missing",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("registerPackagedManifest registers the packaged manifest exactly once", async () => {
  const root = await Deno.makeTempDir({ prefix: "floorp-package-test-" });
  try {
    const manifest = path.join(root, "chrome.manifest");
    await Deno.writeTextFile(manifest, "manifest chrome/chrome.manifest\n");
    registerPackagedManifest(root);
    registerPackagedManifest(root);
    assertEquals(
      await Deno.readTextFile(manifest),
      "manifest chrome/chrome.manifest\nmanifest noraneko/noraneko.manifest\n",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("copyProductionAssets copies every mount into the app", async () => {
  const root = await Deno.makeTempDir({ prefix: "floorp-package-test-" });
  try {
    const projectRoot = path.join(root, "project");
    for (const [, relativeSource] of PACKAGE_MOUNTS) {
      const directory = path.join(projectRoot, relativeSource);
      await Deno.mkdir(directory, { recursive: true });
      await Deno.writeTextFile(
        path.join(directory, "index.js"),
        relativeSource,
      );
    }
    const noranekoDir = path.join(root, "app", "Resources", "noraneko");
    await copyProductionAssets(projectRoot, noranekoDir);

    for (const [subdir, relativeSource] of PACKAGE_MOUNTS) {
      assertEquals(
        await Deno.readTextFile(path.join(noranekoDir, subdir, "index.js")),
        relativeSource,
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("copyProductionAssets names the missing production build", async () => {
  const root = await Deno.makeTempDir({ prefix: "floorp-package-test-" });
  try {
    await assertRejects(
      () => copyProductionAssets(root, path.join(root, "app", "noraneko")),
      Error,
      "Production asset directory is missing",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("macAppPath points at the runtime bundle", () => {
  assertEquals(
    macAppPath("/tmp/runtime"),
    path.join("/tmp/runtime", "floorp", "Floorp.app"),
  );
});

Deno.test("restorePristineXhtml replaces dev-modified browser and preferences XHTML", async () => {
  const root = await Deno.makeTempDir({ prefix: "floorp-package-test-" });
  try {
    const resources = path.join(root, "Resources");
    const browserDir = path.join(
      resources,
      "browser/chrome/browser/content/browser",
    );
    await Deno.mkdir(path.join(browserDir, "preferences"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      path.join(browserDir, "browser.xhtml"),
      "<html>dev</html>\n",
    );
    await Deno.writeTextFile(
      path.join(browserDir, "preferences", "preferences.xhtml"),
      "<html>dev http://localhost:*</html>\n",
    );
    const archive = path.join(root, "browser-omni.ja");
    await Deno.writeFile(
      archive,
      zipSync({
        "chrome/browser/content/browser/browser.xhtml": strToU8(
          "<html>pristine</html>\n",
        ),
        "chrome/browser/content/browser/preferences/preferences.xhtml": strToU8(
          "<html>pristine</html>\n",
        ),
      }),
    );

    await restorePristineXhtml(archive, resources);

    assertEquals(
      await Deno.readTextFile(path.join(browserDir, "browser.xhtml")),
      "<html>pristine</html>\n",
    );
    assertEquals(
      await Deno.readTextFile(
        path.join(browserDir, "preferences", "preferences.xhtml"),
      ),
      "<html>pristine</html>\n",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("restorePristineXhtml rejects a missing archive that left a localhost CSP", async () => {
  const root = await Deno.makeTempDir({ prefix: "floorp-package-test-" });
  try {
    const resources = path.join(root, "Resources");
    const preferences = path.join(
      resources,
      "browser/chrome/browser/content/browser/preferences/preferences.xhtml",
    );
    await Deno.mkdir(path.dirname(preferences), { recursive: true });
    await Deno.writeTextFile(
      preferences,
      '<meta content="default-src chrome: http://localhost:*">\n',
    );
    await assertRejects(
      () =>
        restorePristineXhtml(
          path.join(root, "missing-browser-omni.ja"),
          resources,
        ),
      Error,
      "still trusts localhost",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("defaultBrowserArchivePath resolves the unpack backup", () => {
  assertEquals(
    defaultBrowserArchivePath("/tmp/_dist/bin/floorp/Floorp.app"),
    path.join("/tmp/_dist/bin", "omni-archives-backup", "browser-omni.ja"),
  );
});
