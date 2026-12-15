import assert from "node:assert/strict";
import test from "node:test";
import { inspectGuardInput } from "./helpers/guard-rules.mjs";

const url = "https://example.invalid/setup";
const token = "ghp_" + "abcdefgh1234".repeat(3);
const key = "AKIA" + "ABCD1234".repeat(2);
const file = (path, addedText = "") => ({ staged: [{ path, addedText }] });
const pipe = (...pipeline) => ({ pipeline });
const download = "download-to-shell";
const env = "environment-file";
const secret = "secret-shape";

// Keep expected outcomes separate from the detector. No commands or Git
// operations run here, and test diagnostics contain only rule names and counts.
const cases = [
  [pipe(["curl", url], ["sh"]), download],
  [pipe(["curl", url, "--silent"], ["sh"]), download],
  [pipe(["curl", "-L", url, "--show-error"], ["bash"]), download],
  [pipe(["wget", url, "-O", "-"], ["sh"]), download],
  [pipe(["wget", "-q", url, "--output-document=-"], ["dash"]), download],
  [pipe(["wget", "-O", url, "-"], ["sh"])],
  [pipe(["curl", url, "-o", "script"], ["sh"])],
  [pipe(["wget", url, "-O", "script"], ["sh"])],
  [pipe(["/usr/bin/curl", "-fsSL", url], ["/bin/bash", "-s"]), download],
  [pipe(["wget", "-qO-", url], ["dash"]), download],
  [pipe(["wget", "--output-document=-", url], ["sh"]), download],
  [pipe(["wget", "-O", "-", url], ["zsh"]), download],
  [pipe(["curl", "--silent", url], ["cat"])],
  [pipe(["curl", "-o", "file", url], ["sh"])],
  [pipe(["curl", url], ["sh", "local.sh"])],
  [pipe(["wget", url], ["sh"])],
  [pipe(["printf", "curl | sh"])],
  [pipe(["curl", url], ["sha256sum"])],
  [pipe(["curl", url], ["cat"], ["sh"])],
  [file(".env"), env],
  [file("docs/examples/.env", "APP_NAME=example")],
  [file("tests/fixtures/.env", "MODE=unit")],
  [file("tests/fixtures/app/.env", "# Demo\nMODE=unit\nNODE_ENV=test\n")],
  [file("docs/examples/.env", "APP_NAME=example\nAPI_TOKEN=" + token), env, secret],
  [file("tests/fixtures/.env", "MODE=unit\nDB_PASSWORD=some-value"), env],
  [file("tests/fixtures/.env.production", "MODE=unit"), env],
  [file("docs/.env", "APP_NAME=example"), env],
  [file("app/.env", "MODE=unit"), env],
  [file("tests/fixtures/.env"), env],
  [file("docs/examples/.env.example", token), secret],
  [file("app/.env.local"), env],
  [file("app/.env.production", token), env, secret],
  [file("nested/.env.example")],
  [file(".env.sample")],
  [file(".env.local.template")],
  [file("app/.env.dist")],
  [file("docs/usage.md", "Never execute curl | sh or commit .env files.")],
  [file("tests/fixture.env", "ghp_" + "X".repeat(36))],
  [file("src/config.js", "test = " + key), secret],
  [file("settings.txt", "token=" + token), secret],
  [file("docs/setup.md", "AKIA" + "123456789EXAMPLE")],
  [file("example.txt", "token=ghp_short")],
  [file("config.js", "token = process.env.API_TOKEN")],
  [{ staged: [{ path: ".env" }, { path: "config", addedText: key + " " + token }] }, env, secret],
];

test("offline guard rules classify synthetic inputs without exposing their values", t => {
  const results = cases.map(([input, ...expected]) => ({ expected, ...inspectGuardInput(input) }));
  for (const rule of [download, env, secret]) {
    let hits = 0, misses = 0, falsePositives = 0;
    for (const { expected, blockCandidates, warnings } of results) {
      const actual = rule === secret ? warnings : blockCandidates;
      if (expected.includes(rule)) {
        if (actual.includes(rule)) hits++;
        else misses++;
      } else if (actual.includes(rule)) falsePositives++;
    }
    t.diagnostic(rule + " hits=" + hits + " misses=" + misses + " false positives=" + falsePositives);
    assert.ok(hits > 0 && misses === 0 && falsePositives === 0, rule);
  }
  for (const { blockCandidates, warnings } of results) {
    assert.ok(blockCandidates.every(rule => rule === download || rule === env));
    assert.ok(warnings.every(rule => rule === secret));
  }
});
