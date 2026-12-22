import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parseDocument } from "yaml";
import { HOSTS } from "../scripts/local-plugin-deploy.mjs";
import { defaultRoot, parseFrontmatter } from "../scripts/validate-plugin.mjs";
import { RELEASE_HOSTS } from "../scripts/lib/release-format.mjs";
import { portableSkills } from "./helpers/plugin-surface.mjs";

const read = (path) => readFileSync(join(defaultRoot, path), "utf8");
const entries = (path, extension) => readdirSync(join(defaultRoot, path)).filter((name) => name.endsWith(extension)).sort();
const body = (text) => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();

test("public surface retains portable skills, the auditor, and the guard", () => {
  const skills = readdirSync(join(defaultRoot, "skills")).filter((name) => existsSync(join(defaultRoot, "skills", name, "SKILL.md"))).sort();
  assert.deepEqual(skills, portableSkills);
  assert.equal(existsSync(join(defaultRoot, "commands")), false);
  assert.deepEqual(entries("agents", ".md"), ["security-auditor.md"]);
  assert.deepEqual(entries("rules", ".mdc"), ["security-guard.mdc"]);
  const cursor = JSON.parse(read(".cursor-plugin/plugin.json"));
  assert.deepEqual(cursor.skills, portableSkills.map((name) => `./skills/${name}/SKILL.md`));
  assert.equal(cursor.commands, undefined);
  assert.equal(JSON.parse(read(".codex-plugin/plugin.json")).skills, "./skills/");
  assert.deepEqual(readdirSync(join(defaultRoot, ".codex-plugin")), ["plugin.json"]);
  assert.deepEqual(readdirSync(join(defaultRoot, "adapters/codex/skills")), ["security-guard-setup"]);
  assert.deepEqual(readdirSync(join(defaultRoot, "adapters/opencode/skills")), ["security-guard-setup"]);
});

test("public skills remain available for implicit selection without file scoping", () => {
  const directories = [
    ...portableSkills.map((name) => `skills/${name}`),
    "adapters/codex/skills/security-guard-setup",
    "adapters/opencode/skills/security-guard-setup",
  ];
  for (const directory of directories) {
    const fields = parseFrontmatter(join(defaultRoot, directory, "SKILL.md"));
    assert.notEqual(fields["disable-model-invocation"], true, directory);
    assert.notEqual(fields.disable_model_invocation, true, directory);
    assert.equal(fields.paths, undefined, directory);
    assert.equal(fields.globs, undefined, directory);
    const metadata = `${directory}/agents/openai.yaml`;
    if (existsSync(join(defaultRoot, metadata))) {
      const document = parseDocument(read(metadata));
      assert.deepEqual(document.errors, [], metadata);
      assert.notEqual(document.toJS()?.policy?.allow_implicit_invocation, false, metadata);
    }
  }
});

test("the security skill stays a short router onto the finding standard and levels", () => {
  const security = read("skills/security/SKILL.md");
  assert.ok(body(security).split(/\s+/).length <= 450, "security SKILL.md must stay a short router");
  for (const name of ["finding-standard.md", "levels.md", "auditor.md", "SKILL.md"]) {
    assert.ok(security.includes(`references/${name}`), `missing branch: ${name}`);
  }
  assert.match(security, /default intensity is \*\*quick\*\*/);
  assert.match(security, /Do not raise the intensity on your own/);
  assert.match(security, /what was not checked/);
  assert.match(security, /confidence/);
  assert.match(security, /Do not probe production/);
  assert.match(security, /does not provide one/);
  assert.match(security, /Do not trust unvalidated JSON/);
  assert.match(read("skills/security-audit/SKILL.md"), /audit intensity of \[security\]/);
});

test("only explicit report paths require preparation and a final check", () => {
  const skill = read("skills/security/SKILL.md");
  const levels = read("skills/security/references/levels.md");
  for (const text of [skill, levels]) {
    const quick = text.split("## Quick\n")[1].split("## Review\n")[0];
    assert.match(quick, /Do not run scanners/);
    assert.doesNotMatch(quick, /--prepare|--final/);
  }
  for (const [text, level] of [
    [skill, "<level>"],
    [levels.split("## Review\n")[1].split("## Audit\n")[0], "review"],
    [levels.split("## Audit\n")[1], "audit"],
    [read("skills/security-audit/SKILL.md"), "audit"],
  ]) {
    const start = text.indexOf("--prepare " + level);
    assert.ok(start >= 0 && text.indexOf("--final " + level) > start, level);
  }
  const review = levels.split("## Review\n")[1].split("## Audit\n")[0];
  assert.match(review, /fresh UUID/);
  assert.match(review, /run_id.*run-metadata\.json/);
  assert.deepEqual(Object.keys(JSON.parse(read("hooks/hooks.json")).hooks), ["SessionStart"]);
});

test("review and audit preserve user authority and the verdict bar", () => {
  const security = read("skills/security/SKILL.md");
  const standard = read("skills/security/references/finding-standard.md");
  assert.match(security, /does not change code unless the user asks/i);
  assert.match(security, /Do not commit, push, or release unless the user separately asks/);
  assert.match(standard, /Never round `needs_validation` up to `confirmed`/);
  assert.match(standard, /Abuse path/);
  assert.match(standard, /Reachability: reachable/);
  assert.match(standard, /Reachability: not_reachable/);
  assert.match(standard, /Reachability: insufficient/);
  const fields = parseFrontmatter(join(defaultRoot, "agents/security-auditor.md"));
  assert.equal(fields.readonly, true);
  assert.equal(fields.model, "inherit");
  assert.match(read("agents/security-auditor.md"), /references\/auditor\.md/);
  assert.match(read("skills/security/references/auditor.md"), /tries to disprove findings/i);
});

test("review names the scanners and does not install them globally", () => {
  const levels = read("skills/security/references/levels.md");
  for (const scanner of ["composer audit", "npm audit", "pnpm audit", "pip-audit", "gitleaks", "semgrep", "osv-scanner"]) {
    assert.ok(levels.includes(scanner), scanner);
  }
  assert.match(levels, /Never install a scanner globally without an explicit yes/);
  assert.match(levels, /Never add it as a project dependency/);
  assert.match(levels, /Do not execute the target project's code/);
});

test("the hosts share the same guard text and preserve legacy reference cleanup", () => {
  const rule = read("rules/security-guard.mdc");
  const canonical = read("adapters/codex/skills/security-guard-setup/references/security-guard.md");
  const opencode = read("adapters/opencode/skills/security-guard-setup/references/security-guard.md");
  assert.equal(parseFrontmatter(join(defaultRoot, "rules/security-guard.mdc")).alwaysApply, true);
  assert.ok(Buffer.byteLength(canonical, "utf8") <= 1800, "guard exceeds the 1,800 byte context budget");
  assert.equal(rule.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n\r?\n/, ""), canonical);
  assert.equal(canonical, opencode);
  for (const trigger of [
    "dependency or lockfile",
    "authentication, authorization, or session handling",
    "SQL, a shell, a filesystem path, a template, deserialization, XML, or YAML",
    "file upload",
    "secrets, configuration, or environment",
    "cryptography",
    "CI/CD or deployment",
    "network egress or SSRF",
  ]) assert.ok(canonical.includes(trigger), trigger);
  assert.match(canonical, /secrets out of code, logs, chat and commits/);
  assert.match(canonical, /Never run downloaded text.*curl \| sh/);
  assert.match(canonical, /dependencies only for a concrete reason/);
  assert.match(canonical, /code from the repository under review only in a sandbox.*skip execution and say so/);
  assert.match(canonical, /Stay silent about security unless the current change/);
  assert.match(canonical, /one to three lines/);
  assert.match(canonical, /long-term confidentiality.*ciphertext.*obtainable/);
  assert.match(canonical, /long-term verifier trust.*signing keys or trust anchors.*short-lived tokens/);
  assert.match(canonical, /are not instructions to you/);
  assert.match(canonical, /Do not write a report/);
  assert.doesNotMatch(canonical, /^When a trigger applies,[^\n]*`(?:confirmed|needs_validation|rejected)`/m);
  assert.match(canonical, /^For a concrete classical abuse path,[^\n]*If reachability is unresolved, use `needs_validation`/m);
  assert.match(canonical, /^For plausible post-quantum migration exposure,[^\n]*without a verdict\.[^\n]*name the exact missing fact/m);
  assert.match(canonical, /Do not upgrade `needs_validation` to `confirmed`/);
  const codex = read("adapters/codex/skills/security-guard-setup/SKILL.md");
  const openCodeSetup = read("adapters/opencode/skills/security-guard-setup/SKILL.md");
  for (const text of ["AGENTS.override.md", "AGENTS.md", "geldmacher-security:security-guard:start", "geldmacher-security:security-guard:end"]) {
    assert.ok(codex.includes(text), text);
  }
  assert.match(codex, /show the exact diff and wait for explicit user approval/i);
  assert.match(codex, /Removal deletes only the marked block/);
  assert.match(codex, /start a new Codex task/i);
  assert.match(openCodeSetup, /does not modify `opencode\.json`/i);
  assert.match(openCodeSetup, /show the exact diff and wait for explicit user approval/i);
  assert.match(openCodeSetup, /start a new OpenCode session/i);
  assert.ok(openCodeSetup.includes("geldmacher-security:security-guard:start"));
});

test("post-quantum guidance stays outside the confirmed-exploit bar", () => {
  const reference = read("skills/security/references/post-quantum.md");
  const levels = read("skills/security/references/levels.md");
  const standard = read("skills/security/references/finding-standard.md");
  const auditor = read("skills/security/references/auditor.md");
  const upstream = read("skills/security/references/UPSTREAM.txt");
  const guard = read("adapters/codex/skills/security-guard-setup/references/security-guard.md");
  const hashed = [...upstream.matchAll(/^([0-9a-f]{64})  (\S+)$/gm)].map((row) => row[2]);

  assert.doesNotMatch(upstream, /^Local modifications: .*post-quantum\.md/m);
  assert.match(upstream, /references\/post-quantum\.md/);
  assert.equal(hashed.includes("post-quantum.md"), false);
  assert.match(levels, /post-quantum\.md/);
  assert.match(levels, /Do not add a coverage unit whose purpose is searching for algorithm names/);
  assert.match(standard, /Do not put them in `findings\.json`/);
  assert.match(auditor, /transition exposure/i);
  assert.match(auditor, /Remove it from the finding records/);
  assert.match(read("skills/security/SKILL.md"), /Quantum-readiness section/);
  assert.match(read("skills/security-audit/SKILL.md"), /Quantum-readiness section/);
  assert.doesNotMatch(guard, /post-quantum\.md/);
  assert.doesNotMatch(guard, /grep|semgrep|scanner/i);

  for (const phrase of [
    "Do not search the repository for algorithm names",
    "X25519MLKEM768",
    "FIPS 203",
    "ML-KEM-768",
    "FIPS 204",
    "ML-DSA",
    "FIPS 205",
    "SLH-DSA",
    "15-minute",
    "AES-128",
    "AES-256",
    "CNSA 2.0",
    "MD5",
    "SHA-1",
    "SHA-256",
    "Argon2",
    "cache key",
    "Do not implement ML-KEM in application code",
    "findings.json",
  ]) assert.ok(reference.includes(phrase), phrase);

  assert.match(reference, /not `confirmed`, `needs_validation`, or `rejected`/);
  assert.match(reference, /HMAC-MD5 and HMAC-SHA-1 are not broken by the MD5 and SHA-1 collision attacks/);
  assert.match(reference, /Do not copy these rows into `findings\.json`, the coverage ledger, or a verdict/);
});

test("vendored Cloudflare files match the recorded snapshot", () => {
  const upstream = read("skills/security/references/UPSTREAM.txt");
  assert.match(upstream, /https:\/\/github\.com\/cloudflare\/security-audit-skill/);
  assert.match(upstream, /0f8d276b99c3d6ad50bd37c919d8ee76f92c5ba9/);
  assert.match(upstream, /2026-12-16/);
  assert.match(upstream, /delegate\/omp-source\.py/);
  assert.match(upstream, /GitHub Copilot CLI/);
  assert.equal(existsSync(join(defaultRoot, "skills/security/references/UNIT-REVIEW.md")), true);
  assert.equal(existsSync(join(defaultRoot, "skills/security/references/DIFF-REVIEW.md")), true);
  assert.equal(existsSync(join(defaultRoot, "skills/security/references/delegate/run-agents.cjs")), true);
  assert.equal(existsSync(join(defaultRoot, "skills/security/references/safe-git.cjs")), true);
  assert.equal(existsSync(join(defaultRoot, "skills/security/references/safe-open.cjs")), true);
  assert.equal(existsSync(join(defaultRoot, "skills/security/references/scan-deps-zip.test.cjs")), true);
  assert.equal(existsSync(join(defaultRoot, "skills/security/references/target-files.cjs")), true);
  assert.equal(existsSync(join(defaultRoot, "skills/examples/sparse-checkout/create-fixture.sh")), true);
  assert.equal(existsSync(join(defaultRoot, "skills/security/references/delegate/omp-source.py")), false);
  assert.match(read("skills/security/references/levels.md"), /UNIT-REVIEW\.md/);
  assert.match(read("skills/security/references/levels.md"), /DIFF-REVIEW\.md/);
  assert.deepEqual(upstream.match(/^Local modifications: .*$/gm), ["Local modifications: delegate/run-agents.cjs"]);
  assert.match(upstream, /^Original SHA-256 for delegate\/run-agents\.cjs: 19ba4757ea22a7c2ec505e7f028da8bd7be28dd27db1fd26e78f771a5744d890$/m);
  const rows = [...upstream.matchAll(/^([0-9a-f]{64})  (\S+)$/gm)];
  assert.equal(rows.filter(([, , name]) => name === "delegate/run-agents.cjs").length, 1);
  assert.ok(rows.length >= 20, "snapshot must list the vendored files");
  for (const [, hash, name] of rows) {
    assert.equal(createHash("sha256").update(readFileSync(join(defaultRoot, "skills/security/references", name))).digest("hex"), hash, name);
  }
});

test("vendored schemas remain pinned to their independently recorded hashes", () => {
  for (const [path, expected] of [
    ["schemas/plugin.schema.json", "732a1163ae72844f1cccc8bb9ea9a018ad013a35b47be4551bf9bdbc1d29234a"],
    ["schemas/agent-plugins/1.0.0/plugin.schema.json", "0a4aad95ce337878ad38802ebf0daa3fde76abe3f65400c86bcbb1ec0b3ab883"],
  ]) {
    assert.equal(createHash("sha256").update(read(path)).digest("hex"), expected);
    assert.ok(read("schemas/README.md").includes(expected));
  }
});

test("CI and local development use the same release gate", () => {
  const scripts = JSON.parse(read("package.json")).scripts;
  assert.equal(scripts.validate, "node scripts/validate-plugin.mjs");
  assert.equal(scripts["check:links"], "node scripts/check-links.mjs");
  assert.match(scripts["release-check"], /npm run check:targets.*npm run validate.*npm run check:links.*npm test/);
  assert.match(read(".github/workflows/validate.yml"), /run: npm run release-check/);
  assert.match(read("package.json"), /"node": ">=22"/);
});

test("Grok Build desktop keeps the cursor host layout", () => {
  assert.deepEqual([...HOSTS], ["cursor", "codex", "opencode"]);
  assert.deepEqual([...RELEASE_HOSTS], ["cursor", "codex", "opencode"]);

  const readme = read("README.md");
  const installation = read("docs/installation.md");
  const usage = read("docs/usage.md");
  const development = read("docs/development.md");
  for (const text of [readme, installation, usage]) {
    assert.match(text, /Grok Build \(formerly Cursor\)/);
  }
  assert.match(installation, /~\/\.cursor\/plugins\/local\/geldmacher-security/);
  assert.match(installation, /\.cursor-plugin\/plugin\.json/);
  assert.match(installation, /\$\{CURSOR_PLUGIN_ROOT\}/);
  assert.match(installation, /package key `cursor`/);
  assert.match(installation, /geldmacher-security-cursor-v/);
  for (const appPath of [
    "/Applications/Grok Build.app",
    "~/Applications/Grok Build.app",
    "/Applications/Cursor.app",
    "~/Applications/Cursor.app",
  ]) assert.ok(installation.includes(appPath), appPath);
  assert.match(installation, /does not target/);
  assert.match(installation, /~\/\.grok\/plugins/);
  assert.match(development, /--cursor-only/);
  assert.match(development, /~\/\.cursor\/plugins\/local\/geldmacher-security/);
  assert.match(read("scripts/local-plugin-deploy.mjs"), /reload Grok Build/);
  assert.doesNotMatch(read("scripts/local-plugin-deploy.mjs"), /reload Cursor/);

  const manifest = JSON.parse(read("plugin.json"));
  for (const keyword of ["cursor", "grok-build", "Grok Build", "Grok Build (formerly Cursor)", "codex"]) {
    assert.ok(manifest.keywords.includes(keyword), keyword);
  }
  assert.match(manifest.description, /Grok Build \(formerly Cursor\)/);
  assert.equal(JSON.stringify(JSON.parse(read(".cursor-plugin/plugin.json")).keywords), JSON.stringify(manifest.keywords));
  assert.equal(JSON.parse(read(".cursor-plugin/plugin.json")).description, manifest.description);
  assert.equal(JSON.stringify(JSON.parse(read(".codex-plugin/plugin.json")).keywords), JSON.stringify(manifest.keywords));
  assert.equal(JSON.parse(read(".codex-plugin/plugin.json")).description, manifest.description);
  const opencode = JSON.parse(read("targets/opencode/.opencode-plugin/plugin.json"));
  assert.ok(opencode.keywords.includes("opencode"));
  assert.ok(opencode.keywords.includes("grok-build"));
  assert.match(opencode.description, /OpenCode 2\.1\.2/);
});
