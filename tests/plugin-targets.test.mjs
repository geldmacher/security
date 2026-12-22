import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { buildPluginTargets, validateBuiltTarget } from "../scripts/build-plugin-targets.mjs";
import { checkLinks } from "../scripts/check-links.mjs";
import { defaultRoot } from "../scripts/validate-plugin.mjs";

import { portableSkills } from "./helpers/plugin-surface.mjs";
import { openCodePortableSkills } from "../scripts/plugin-components.mjs";

test("packages contain only runtime files, licenses, required artwork and target schemas", () => {
  const temporary = mkdtempSync(join(tmpdir(), "security-doc-boundary-"));
  try {
    const source = join(temporary, "source");
    cpSync(defaultRoot, source, { recursive: true,
      filter: (path) => ![".git", ".build", "node_modules"].includes(path.split(/[\\/]/).at(-1)),
    });
    writeFileSync(join(source, "docs", "future-guide.md"), "Additional documentation sentinel\n");
    const references = "skills/security/references";
    const testPaths = ["synthetic.test.mjs", "synthetic.test.integration.mjs", "synthetic.test.mjs.snap", "synthetic.test.js.map"]
      .map((name) => join(references, name));
    for (const path of testPaths) writeFileSync(join(source, path), "export {};\n");
    const runtime = join(references, "synthetic.test-helper.mjs");
    writeFileSync(join(source, runtime), "export {};\n");
    const built = buildPluginTargets(join(temporary, "targets"), source);
    for (const target of ["agent-plugins", "cursor", "codex", "opencode"]) {
      const snapshot = directorySnapshot(built[target].path);
      const paths = Object.keys(snapshot);
      assert.deepEqual(paths.filter((path) => path.startsWith("docs/")).sort(), [
        "docs/installation.md",
      ]);
      const needsLogo = target === "cursor" || target === "codex";
      assert.deepEqual(paths.filter((path) => path.startsWith("assets/")), needsLogo ? ["assets/logo.svg"] : [], target);
      if (needsLogo) assert.deepEqual(snapshot["assets/logo.svg"], readFileSync(join(source, "assets/logo.svg")));
      for (const path of ["LICENSE", "skills/security/references/LICENSE", "docs/installation.md"]) {
        assert.deepEqual(snapshot[path], readFileSync(join(source, path)), `${target} must preserve ${path}`);
      }
      for (const excluded of ["README.md", "CHANGELOG.md", "docs/usage.md", "skills/security/references/UPSTREAM.txt"]) {
        assert.equal(Object.hasOwn(snapshot, excluded), false, `${target} must exclude ${excluded}`);
      }
      assert.deepEqual(snapshot[runtime], readFileSync(join(source, runtime)), target);
      assert.deepEqual(paths.filter((path) => basename(path).includes(".test.")), [],
        `${target} must exclude colocated test files`);
      for (const leaked of testPaths) {
        const path = join(built[target].path, leaked);
        writeFileSync(path, "unexpected file\n");
        assert.throws(() => validateBuiltTarget(built[target].path, target, built.version), /leaked test file/);
        rmSync(path);
      }
      assert.equal(paths.some((path) => path.startsWith("schemas/")), target === "agent-plugins");
      assert.equal(Object.hasOwn(snapshot, "skills/security-install-release/SKILL.md"), true);
      assert.equal(Object.hasOwn(snapshot, "skills/install-new-release-from-repo/SKILL.md"), false);
      assert.equal(Object.hasOwn(snapshot, "skills/install-new-release-from-repo/scripts/install-release.mjs"),
        target === "cursor" || target === "codex");
      assert.equal(Object.hasOwn(snapshot, ".cursor-plugin/marketplace.json"), false);
      assert.deepEqual(checkLinks(built[target].path), []);
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

function directorySnapshot(directory, prefix = "", includeDirectories = false) {
  const snapshot = {};
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    const relativePath = prefix ? join(prefix, entry.name) : entry.name;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (includeDirectories) snapshot[`${relativePath}/`] = null;
      Object.assign(snapshot, directorySnapshot(path, relativePath, includeDirectories));
    }
    else snapshot[relativePath] = readFileSync(path);
  }
  return snapshot;
}

function assertDirectorySnapshotsEqual(actual, expected, label) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${label}: file list differs`);
  for (const [path, contents] of Object.entries(expected)) {
    assert.equal(actual[path].equals(contents), true, `${label}: contents differ for ${path}`);
  }
}

test("deterministic allowlists isolate Agent Plugins, Cursor, and Codex bundles", () => {
  const output = mkdtempSync(join(tmpdir(), "efficiency-target-test-"));
  try {
    const first = buildPluginTargets(join(output, "first"));
    const second = buildPluginTargets(join(output, "second"));
    for (const target of ["agent-plugins", "cursor", "codex", "opencode"]) {
      assert.equal(first[target].hash, second[target].hash);
      for (const asset of [
        "references/report-schema.json",
        "references/validate-findings.cjs",
        "references/RECONNAISSANCE.md",
        "references/finding-standard.md",
        "references/post-quantum.md",
        "references/LICENSE",
        "references/diff-review/examples/github-actions.yml",
        "references/diff-review/examples/gitlab-ci.yml",
        "references/unit-review/examples/github-actions.yml",
        "references/unit-review/examples/gitlab-ci.yml",
      ]) {
        assert.ok(existsSync(join(first[target].path, "skills/security", asset)), `${target} missing security reference: ${asset}`);
      }
      const root = first[target].path;
      assert.deepEqual(Object.keys(directorySnapshot(root)).filter((path) => basename(path) === "validate-findings.cjs"), [
        join("skills", "security", "references", "validate-findings.cjs"),
      ], `${target} must retain one findings validator`);
      const entrypoint = join(root, "skills", "security", "SKILL.md");
      const references = [...readFileSync(entrypoint, "utf8").matchAll(/\]\(([^)]+)\)/g)]
        .map(([, link]) => resolve(dirname(entrypoint), link));
      for (const reference of ["finding-standard.md", "levels.md"]) {
        assert.ok(references.includes(join(root, "skills/security/references", reference)),
          `${target} security skill must reach ${reference}`);
      }
      const validatorLink = readFileSync(entrypoint, "utf8").match(/\]\(([^)]+validate-report\.mjs)\)/);
      assert.ok(validatorLink, `${target} security skill must link the report validator`);
      assert.equal(resolve(dirname(entrypoint), validatorLink[1]), join(root, "skills/security/scripts/validate-report.mjs"));
    }

    const portableManifest = JSON.parse(readFileSync(join(first["agent-plugins"].path, "plugin.json")));
    assert.equal(portableManifest.name, "geldmacher-security");
    assert.equal(portableManifest.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    assert.equal(existsSync(join(first["agent-plugins"].path, "schemas", "agent-plugins", "1.0.0", "plugin.schema.json")), true);
    assert.equal(JSON.parse(readFileSync(join(first.cursor.path, ".cursor-plugin", "plugin.json"))).name, "geldmacher-security");
    const codexManifest = JSON.parse(readFileSync(join(first.codex.path, ".codex-plugin", "plugin.json")));
    assert.equal(codexManifest.name, "geldmacher-security");
    assert.equal(codexManifest.skills, "./skills/");

    for (const name of portableSkills) {
      assert.equal(existsSync(join(first["agent-plugins"].path, "skills", name, "SKILL.md")), true);
      assert.equal(existsSync(join(first.cursor.path, "skills", name, "SKILL.md")), true);
      assert.equal(existsSync(join(first.codex.path, "skills", name, "SKILL.md")), true);

      const expectedPortableSnapshot = Object.fromEntries(
        Object.entries(directorySnapshot(join(defaultRoot, "skills", name)))
          .filter(([path]) => {
            const normalized = path.replaceAll("\\", "/");
            return !(name === "security" && normalized === "references/UPSTREAM.txt")
              && !/\.test\./.test(basename(normalized));
          }),
      );
      const portableSnapshot = directorySnapshot(join(first["agent-plugins"].path, "skills", name));
      assertDirectorySnapshotsEqual(portableSnapshot, expectedPortableSnapshot,
        `${name} differs between repository source and Agent Plugins`);
      const nativeSnapshot = { ...portableSnapshot };
      if (name === "security") {
        nativeSnapshot["references/audit-guide.md"] = nativeSnapshot["references/SKILL.md"];
        delete nativeSnapshot["references/SKILL.md"];
        nativeSnapshot["SKILL.md"] = Buffer.from(String(nativeSnapshot["SKILL.md"]).replace("(references/SKILL.md)", "(references/audit-guide.md)"));
        const packagedGuideLink = "[the Cloudflare audit guide `audit-guide.md`](audit-guide.md). In the vendored references, `SKILL.md` means this guide.";
        nativeSnapshot["references/levels.md"] = Buffer.from(String(nativeSnapshot["references/levels.md"]).replace(
          "[the vendored Cloudflare skill](SKILL.md)",
          packagedGuideLink,
        ));
        for (const [path, contents] of Object.entries(nativeSnapshot)) {
          if (!path.endsWith(".md")) continue;
          const text = String(contents);
          if (text.includes("](SKILL.md")) nativeSnapshot[path] = Buffer.from(text.replaceAll("](SKILL.md", "](audit-guide.md"));
        }
      }
      const explicitSkill = name === "security-install-release";
      const withInvocationPolicy = (snapshot) => explicitSkill ? {
        ...snapshot,
        "SKILL.md": Buffer.from(String(snapshot["SKILL.md"]).replace(/^---\n/, "---\ndisable-model-invocation: true\n")),
      } : snapshot;
      assertDirectorySnapshotsEqual(directorySnapshot(join(first.cursor.path, "skills", name)), withInvocationPolicy(nativeSnapshot),
        `${name} differs between Agent Plugins and Cursor`);
      const { "agents/openai.yaml": codexMetadata, ...codexSnapshot } = directorySnapshot(join(first.codex.path, "skills", name));
      assert.ok(codexMetadata, `${name} Codex display metadata is missing`);
      assertDirectorySnapshotsEqual(codexSnapshot, nativeSnapshot, `${name} differs between the native host packages`);
      const openCodeSnapshot = directorySnapshot(join(first.opencode.path, "skills", name));
      assertDirectorySnapshotsEqual(openCodeSnapshot, withInvocationPolicy(portableSnapshot), `${name} differs in OpenCode`);
    }

    assert.equal(existsSync(join(first.opencode.path, "skills", "install-new-release-from-repo")), false);
    assert.equal(existsSync(join(first.cursor.path, "commands")), false);
    assert.deepEqual(
      readdirSync(join(first.opencode.path, "commands")).sort(),
      [...openCodePortableSkills, "security-guard-setup"].map((name) => `${name}.md`).sort(),
    );
    const opencodeManifest = JSON.parse(readFileSync(join(first.opencode.path, ".opencode-plugin", "plugin.json"), "utf8"));
    assert.equal(opencodeManifest.opencodeCompatibility, "2.1.2");
    assert.equal(opencodeManifest.securityGuard, true);
    assert.equal(opencodeManifest.skills, "./skills/");
    const opencodeCommand = readFileSync(join(first.opencode.path, "commands", "security.md"), "utf8");
    assert.match(opencodeCommand, /Load the `security` skill/);
    assert.doesNotMatch(opencodeCommand, /opencode\/autoinvoke|disable-model-invocation|opencode\/slash/);
    assert.equal(existsSync(join(first.opencode.path, "CLAUDE.md")), false);
    assert.equal(existsSync(join(first.opencode.path, "AGENTS.md")), false);
    assert.equal(existsSync(join(first.opencode.path, "agents")), false);
    assert.equal(existsSync(join(first.opencode.path, "rules")), false);
    assert.equal(existsSync(join(first.opencode.path, "skills", "security-guard-setup", "SKILL.md")), true);
    assertDirectorySnapshotsEqual(
      directorySnapshot(join(first.opencode.path, "skills", "security-guard-setup")),
      directorySnapshot(join(defaultRoot, "adapters", "opencode", "skills", "security-guard-setup")),
      "security-guard-setup differs between OpenCode adapter source and package",
    );
    const { "agents/openai.yaml": codexSetupMetadata, ...codexSetupSnapshot } = directorySnapshot(
      join(first.codex.path, "skills", "security-guard-setup"),
    );
    assert.ok(codexSetupMetadata, "security-guard-setup Codex display metadata is missing");
    assertDirectorySnapshotsEqual(
      codexSetupSnapshot,
      directorySnapshot(join(defaultRoot, "adapters", "codex", "skills", "security-guard-setup")),
      "security-guard-setup differs between Codex adapter source and package",
    );
    for (const reference of ["finding-standard.md", "report-schema.json"]) {
      for (const target of [first["agent-plugins"].path, first.cursor.path, first.codex.path, first.opencode.path]) {
        assert.equal(
          existsSync(join(target, "skills", "security", "references", reference)),
          true,
          `${reference} missing from ${target}`,
        );
      }
    }
    assert.equal(existsSync(join(first["agent-plugins"].path, ".cursor-plugin")), false);
    assert.equal(existsSync(join(first["agent-plugins"].path, ".codex-plugin")), false);
    assert.equal(existsSync(join(first["agent-plugins"].path, "commands")), false);
    assert.equal(existsSync(join(first.cursor.path, "plugin.json")), false);
    assert.equal(existsSync(join(first.codex.path, "plugin.json")), false);
    assert.equal(existsSync(join(first.cursor.path, "skills", "security-guard-setup")), false);
    assert.equal(existsSync(join(first.codex.path, "skills", "security-guard-setup", "SKILL.md")), true);
    assert.deepEqual(readdirSync(join(first.codex.path, ".codex-plugin")), ["plugin.json"]);
    assert.equal(existsSync(join(first.codex.path, "commands")), false);
    assert.equal(existsSync(join(first.cursor.path, "AGENTS.md")), false);
    assert.equal(existsSync(join(first["agent-plugins"].path, "AGENTS.md")), false);
    const responseGuidance = readFileSync(join(first.codex.path, "AGENTS.md"), "utf8");
    assert.equal(responseGuidance, readFileSync(join(first.codex.path,
      "skills/security-guard-setup/references/security-guard.md"), "utf8"));
    const cursorRuleBody = readFileSync(join(first.cursor.path, "rules/security-guard.mdc"), "utf8")
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
    assert.equal(responseGuidance.trim(), cursorRuleBody);

    for (const target of [first["agent-plugins"].path, first.cursor.path, first.codex.path, first.opencode.path]) {
      for (const developmentRoot of [".agents", ".build", ".cursor", ".git", "adapters", "node_modules", "tests"]) {
        assert.equal(existsSync(join(target, developmentRoot)), false, `${developmentRoot} leaked into ${target}`);
      }
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("built target validation rejects missing, changed or leaked Codex security guard", () => {
  const output = mkdtempSync(join(tmpdir(), "efficiency-guidance-test-"));
  try {
    const built = buildPluginTargets(join(output, "targets"));
    const guidance = join(built.codex.path, "AGENTS.md");
    const original = readFileSync(guidance);
    const hookFile = join(built.codex.path, "hooks/hooks.json");
    const sessionStart = JSON.parse(readFileSync(hookFile, "utf8")).hooks.SessionStart;
    const matcher = new RegExp(sessionStart[0].matcher);
    for (const source of ["startup", "clear", "compact"]) assert.match(source, matcher);
    for (const source of ["resume", "fork"]) assert.doesNotMatch(source, matcher);
    const outputBytes = execSync(sessionStart[0].hooks[0].command, {
      cwd: output,
      env: { ...process.env, PLUGIN_ROOT: built.codex.path },
    });
    assert.deepEqual(JSON.parse(outputBytes).hookSpecificOutput, {
      hookEventName: "SessionStart",
      additionalContext: original.toString("utf8"),
    });
    rmSync(guidance);
    assert.throws(() => validateBuiltTarget(built.codex.path, "codex", built.version), /regular root AGENTS.md/);
    mkdirSync(guidance);
    assert.throws(() => validateBuiltTarget(built.codex.path, "codex", built.version), /regular root AGENTS.md/);
    rmSync(guidance, { recursive: true });
    writeFileSync(guidance, "Unrelated always-on workflow\n");
    assert.throws(() => validateBuiltTarget(built.codex.path, "codex", built.version), /differs from canonical/);
    writeFileSync(guidance, original);
    assert.doesNotThrow(() => validateBuiltTarget(built.codex.path, "codex", built.version));
    for (const target of ["cursor", "agent-plugins", "opencode"]) {
      writeFileSync(join(built[target].path, "AGENTS.md"), original);
      assert.throws(() => validateBuiltTarget(built[target].path, target, built.version), /AGENTS.md/);
    }
    rmSync(hookFile);
    assert.throws(() => validateBuiltTarget(built.codex.path, "codex", built.version), /declared Security Guard hook/);
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("target builder rejects broad repository and temporary roots before mutation", () => {
  const packagePath = join(defaultRoot, "package.json");
  const packageBefore = readFileSync(packagePath);
  assert.throws(() => buildPluginTargets(defaultRoot), /repository \.build\/plugins directory or a strict temporary-directory descendant/);
  assert.throws(() => buildPluginTargets(join(defaultRoot, ".git")), /repository \.build\/plugins directory or a strict temporary-directory descendant/);
  assert.throws(() => buildPluginTargets(join(defaultRoot, "scripts")), /repository \.build\/plugins directory or a strict temporary-directory descendant/);
  assert.throws(() => buildPluginTargets(tmpdir()), /repository \.build\/plugins directory or a strict temporary-directory descendant/);
  assert.deepEqual(readFileSync(packagePath), packageBefore);
  assert.equal(existsSync(join(defaultRoot, ".git")), true);
  assert.equal(existsSync(join(defaultRoot, "scripts", "build-plugin-targets.mjs")), true);
});

test("temporary source roots and their ancestors stay unchanged when rejected as output", () => {
  const work = mkdtempSync(join(tmpdir(), "efficiency-source-boundary-"));
  const source = join(work, "source");
  try {
    cpSync(defaultRoot, source, { recursive: true,
      filter: (path) => ![".git", ".build", "node_modules"].includes(path.split(/[\\/]/).at(-1)),
    });
    mkdirSync(join(source, ".git"));
    writeFileSync(join(source, ".git", "keep.txt"), "source sentinel\n");
    const before = directorySnapshot(work, "", true);
    for (const root of new Set([source, realpathSync(source)])) {
      for (const output of [root, join(root, ".git"), join(root, "scripts"), join(root, ".build", "plugins"), work]) {
        assert.throws(() => buildPluginTargets(output, root), /source|repository/);
        assert.deepEqual(directorySnapshot(work, "", true), before, `rejected output changed files: ${output}`);
      }
    }
    const built = buildPluginTargets(join(work, "targets"), source);
    assert.equal(built.cursor.files > 0, true);
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test("target builder resets only owned plugin destinations", () => {
  const output = mkdtempSync(join(tmpdir(), "efficiency-target-owned-"));
  const rootSentinel = join(output, "keep.txt");
  const adjacentSentinel = join(output, "cursor", "another-plugin", "keep.txt");
  try {
    writeFileSync(rootSentinel, "root sentinel\n");
    mkdirSync(join(output, "cursor", "another-plugin"), { recursive: true });
    writeFileSync(adjacentSentinel, "adjacent plugin sentinel\n");
    for (const target of ["agent-plugins", "cursor", "codex", "opencode"]) {
      const owned = join(output, target, "geldmacher-security");
      mkdirSync(owned, { recursive: true });
      writeFileSync(join(owned, "stale.txt"), "stale\n");
    }

    const built = buildPluginTargets(output);
    assert.equal(readFileSync(rootSentinel, "utf8"), "root sentinel\n");
    assert.equal(readFileSync(adjacentSentinel, "utf8"), "adjacent plugin sentinel\n");
    for (const target of ["agent-plugins", "cursor", "codex", "opencode"]) {
      assert.equal(existsSync(join(built[target].path, "stale.txt")), false);
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("target builder rejects intermediate symlinks without touching their referent", () => {
  const output = mkdtempSync(join(tmpdir(), "efficiency-target-symlink-"));
  const referent = mkdtempSync(join(tmpdir(), "efficiency-target-referent-"));
  const sentinel = join(referent, "keep.txt");
  try {
    writeFileSync(sentinel, "referent sentinel\n");
    symlinkSync(referent, join(output, "linked"), "dir");
    symlinkSync(join(referent, "missing"), join(output, "dangling"), "dir");
    assert.throws(
      () => buildPluginTargets(join(output, "linked", "nested")),
      /symlink components|resolves outside the temporary directory/,
    );
    assert.throws(
      () => buildPluginTargets(join(output, "dangling", "nested")),
      /symlink components/,
    );
    assert.equal(readFileSync(sentinel, "utf8"), "referent sentinel\n");
    assert.equal(existsSync(join(referent, "nested")), false);
    assert.equal(existsSync(join(referent, "missing")), false);
  } finally {
    rmSync(output, { recursive: true, force: true });
    rmSync(referent, { recursive: true, force: true });
  }
});

test("built-target validation rejects host leaks, test files, non-runtime files, and missing portable components", () => {
  const output = mkdtempSync(join(tmpdir(), "efficiency-target-negative-"));
  try {
    const built = buildPluginTargets(output);
    const portable = built["agent-plugins"].path;
    mkdirSync(join(portable, "commands"));
    assert.throws(() => validateBuiltTarget(portable, "agent-plugins", built.version), /non-portable component/);
    rmSync(join(portable, "commands"), { recursive: true });
    const leakedTest = join(portable, "skills", "security", "references", "leaked.test.cjs");
    writeFileSync(leakedTest, "// leaked test\n");
    assert.throws(() => validateBuiltTarget(portable, "agent-plugins", built.version), /leaked test file/);
    rmSync(leakedTest);
    for (const [leakedPath, label] of [
      ["README.md", "README.md"],
      ["CHANGELOG.md", "CHANGELOG.md"],
      ["docs/usage.md", "docs/usage.md"],
      ["skills/security/references/UPSTREAM.txt", "UPSTREAM.txt"],
    ]) {
      const targetFile = join(portable, leakedPath);
      writeFileSync(targetFile, `# ${label}\n`);
      assert.throws(() => validateBuiltTarget(portable, "agent-plugins", built.version), /leaked non-runtime file/);
      rmSync(targetFile);
    }
    rmSync(join(portable, "skills", "security"), { recursive: true });
    assert.throws(() => validateBuiltTarget(portable, "agent-plugins", built.version), /skills drifted/);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("Codex labels public skills and Cursor rejects duplicate command aliases", () => {
  const output = mkdtempSync(join(tmpdir(), "security-target-skill-selection-"));
  try {
    const built = buildPluginTargets(output);
    const expected = {
      "security": "Security",
      "security-audit": "Security Audit",
      "security-guard-setup": "Security Guard Setup",
    };
    for (const [name, label] of Object.entries(expected)) {
      const metadata = `skills/${name}/agents/openai.yaml`;
      assert.deepEqual(parse(readFileSync(join(built.codex.path, metadata), "utf8")), { interface: { display_name: label } });
      assert.equal(existsSync(join(built.cursor.path, metadata)), false);
      assert.equal(existsSync(join(built.opencode.path, metadata)), false);
    }
    const references = "skills/security/references";
    const upstream = readFileSync(join(defaultRoot, references, "SKILL.md"));
    for (const host of ["cursor", "codex"]) {
      const bundle = built[host].path;
      assert.equal(existsSync(join(bundle, references, "SKILL.md")), false);
      assert.deepEqual(readFileSync(join(bundle, references, "audit-guide.md")), upstream);
      assert.match(readFileSync(join(bundle, "skills/security/SKILL.md"), "utf8"), /\(references\/audit-guide\.md\)/);
      assert.match(readFileSync(join(bundle, references, "levels.md"), "utf8"), /\(audit-guide\.md\)/);
    }
    assert.deepEqual(readFileSync(join(built.opencode.path, references, "SKILL.md")), upstream);
    const commands = join(built.cursor.path, "commands");
    mkdirSync(commands);
    writeFileSync(join(commands, "security.md"), "---\nname: security\ndescription: Duplicate entry.\n---\n");
    assert.throws(() => validateBuiltTarget(built.cursor.path, "cursor", built.version), /without command aliases/);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("built-target validation rejects broken bundle-local documentation links", () => {
  const output = mkdtempSync(join(tmpdir(), "security-target-links-"));
  try {
    const built = buildPluginTargets(output);
    // A guide reached from the install skill can introduce a transitive artwork dependency.
    const guide = join(built.opencode.path, "docs/installation.md");
    writeFileSync(guide, readFileSync(guide, "utf8") + "\n![Logo](../assets/logo.svg)\n");
    assert.throws(
      () => validateBuiltTarget(built.opencode.path, "opencode", built.version),
      /missing link target: .*logo\.svg/,
    );
    rmSync(join(built.cursor.path, "docs", "installation.md"));
    assert.throws(
      () => validateBuiltTarget(built.cursor.path, "cursor", built.version),
      /Markdown links are invalid.*missing link target/s,
    );
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});
