import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("documented shell checksum recipe stops at any damaged download", { skip: process.platform === "win32" }, () => {
  const guide = readFileSync(new URL("../docs/installation.md", import.meta.url), "utf8");
  const recipe = [...guide.matchAll(/```sh\n([\s\S]*?)```/g)].map((match) => match[1]).find((body) => body.startsWith("archive="));
  assert.ok(recipe, "the optional checksum example must be executable");
  const archive = recipe.match(/archive="([^"]+)"/)[1];
  const root = mkdtempSync(join(tmpdir(), "efficiency-checksum-doc-"));
  const good = Buffer.from("verified fixture");
  const hash = createHash("sha256").update(good).digest("hex");
  const files = [archive, "provenance.json", "RELEASE_NOTES.md"];
  try {
    for (const damaged of [null, ...files]) {
      for (const file of files) writeFileSync(join(root, file), file === damaged ? "damaged" : good);
      writeFileSync(join(root, "SHA256SUMS"), files.map((file) => `${hash}  ${file}\n`).join(""));
      const result = spawnSync("sh", [], { cwd: root, input: recipe, encoding: "utf8" });
      assert.ifError(result.error);
      if (damaged) {
        assert.notEqual(result.status, 0, `damaged ${damaged} must fail: ${result.stdout}`);
        if (damaged === archive) assert.doesNotMatch(result.stdout, /provenance.json: OK/);
      } else assert.equal(result.status, 0, result.stderr);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
