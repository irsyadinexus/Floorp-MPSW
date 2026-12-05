// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects } from "@std/assert";
import * as path from "@std/path";
import { strToU8, zipSync } from "fflate";
import { macRuntimeResourcesDir, unpackMacRuntime } from "./runtime_omni.ts";
import { exists } from "./utils.ts";

function makeZip(
  entries: ReadonlyArray<readonly [string, string]>,
): Uint8Array {
  const input: Record<string, Uint8Array> = Object.create(null);
  for (const [name, value] of entries) input[name] = strToU8(value);
  return zipSync(input);
}

async function makeResources(): Promise<{
  root: string;
  resources: string;
}> {
  const root = await Deno.makeTempDir({ prefix: "floorp-omni-test-" });
  const resources = path.join(root, "Floorp.app", "Contents", "Resources");
  await Deno.mkdir(path.join(resources, "browser"), { recursive: true });
  return { root, resources };
}

Deno.test("unpackMacRuntime extracts both archives, preserves originals and is idempotent", async () => {
  const { root, resources } = await makeResources();
  try {
    await Deno.writeFile(
      path.join(resources, "omni.ja"),
      makeZip([
        ["chrome.manifest", "manifest chrome/chrome.manifest\n"],
        ["chrome/chrome.manifest", "content foo foo/\n"],
        [
          "moz-src/browser/components/BrowserGlue.sys.mjs",
          "// browser glue\n",
        ],
      ]),
    );
    await Deno.writeFile(
      path.join(resources, "browser", "omni.ja"),
      makeZip([
        [
          "chrome/browser/content/browser/browser.xhtml",
          "<html></html>\n",
        ],
        ["defaults/preferences/firefox.js", "pref('a', true);\n"],
      ]),
    );

    const first = await unpackMacRuntime(root, { resourcesDir: resources });
    assertEquals(first.status, "unpacked");
    assertEquals(first.archives.length, 2);
    assertEquals(first.backups.length, 2);
    for (const archive of first.backups) {
      assertEquals((await Deno.lstat(archive)).isFile, true);
    }
    assertEquals(
      await Deno.readTextFile(
        path.join(resources, "moz-src/browser/components/BrowserGlue.sys.mjs"),
      ),
      "// browser glue\n",
    );
    assertEquals(
      await Deno.readTextFile(
        path.join(
          resources,
          "browser/chrome/browser/content/browser/browser.xhtml",
        ),
      ),
      "<html></html>\n",
    );
    assertEquals(exists(path.join(resources, "omni.ja")), false);

    const second = await unpackMacRuntime(root, { resourcesDir: resources });
    assertEquals(second.status, "already");
    assertEquals(second.archives, []);
    assertEquals(second.backups, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("unpackMacRuntime rejects a bundle with neither archives nor loose browser.xhtml", async () => {
  const { root, resources } = await makeResources();
  try {
    await assertRejects(
      () => unpackMacRuntime(root, { resourcesDir: resources }),
      Error,
      "neither packaged nor fully unpacked",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("unpackMacRuntime refuses to overwrite an existing runtime file", async () => {
  const { root, resources } = await makeResources();
  try {
    await Deno.writeTextFile(
      path.join(resources, "chrome.manifest"),
      "existing\n",
    );
    await Deno.writeFile(
      path.join(resources, "omni.ja"),
      makeZip([
        ["chrome.manifest", "archive\n"],
        [
          "moz-src/browser/components/BrowserGlue.sys.mjs",
          "// glue\n",
        ],
        [
          "browser/chrome/browser/content/browser/browser.xhtml",
          "<html></html>\n",
        ],
      ]),
    );
    await assertRejects(
      () => unpackMacRuntime(root, { resourcesDir: resources }),
      Error,
      "Refusing to overwrite existing Runtime file",
    );
    assertEquals(
      await Deno.readTextFile(path.join(resources, "chrome.manifest")),
      "existing\n",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("macRuntimeResourcesDir targets the app Resources directory", () => {
  assertEquals(
    macRuntimeResourcesDir("/tmp/runtime"),
    path.join("/tmp/runtime", "floorp", "Floorp.app", "Contents", "Resources"),
  );
});
