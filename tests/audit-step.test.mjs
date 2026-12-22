import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildPluginTargets } from "../scripts/build-plugin-targets.mjs";
import runner from "../skills/security/references/delegate/run-agents.cjs";
import { assessConfirmation, writeCoverageGap } from "../skills/security/scripts/audit-step.mjs";

const wrapper = join(import.meta.dirname, "..", "skills", "security", "scripts", "audit-step.mjs");
const hosts = ["agent-plugins", "cursor", "codex", "opencode"];
const instructionFiles = [
  "skills/security/SKILL.md",
  "skills/security/references/levels.md",
  "skills/security-audit/SKILL.md",
];

function gitRepo() {
  const directory = mkdtempSync(join(tmpdir(), "audit-step-repo-"));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init");
  git("config", "user.email", "audit-step@example.com");
  git("config", "user.name", "audit-step");
  writeFileSync(join(directory, "package.json"), "{}\n");
  git("add", "package.json");
  git("commit", "-m", "init");
  return directory;
}

function run(args, options = {}) {
  return spawnSync(process.execPath, [wrapper, ...args], { encoding: "utf8", ...options });
}

test("confirmation rejects a flag and a non-interactive shell", () => {
  assert.equal(assessConfirmation({ isTTY: true, line: "approve abc", nonce: "abc", args: ["--yes"] }).code, 2);
  const headless = assessConfirmation({ isTTY: false, line: "approve abc", nonce: "abc", args: [] });
  assert.equal(headless.action, "gap");
  assert.equal(headless.code, 3);
  assert.equal(assessConfirmation({ isTTY: true, line: "approve abc", nonce: "abc", args: [] }).action, "run");
  assert.equal(assessConfirmation({ isTTY: true, line: "decline", nonce: "abc", args: [] }).action, "gap");
});

test("the wrapper rejects --yes and does not run the dependency check", () => {
  const repo = gitRepo();
  const out = mkdtempSync(join(tmpdir(), "audit-step-out-"));
  try {
    const result = run(["plan", "--", "deps/scan-deps.cjs", "--repo", repo, "--out", out, "--advisories", "--yes"]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Do not pass `--yes`/);
    assert.throws(() => readFileSync(join(out, "deps.json")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("a non-interactive confirm records a coverage gap and does not send the check", () => {
  const repo = gitRepo();
  const depsOut = mkdtempSync(join(tmpdir(), "audit-step-deps-"));
  const gapOut = mkdtempSync(join(tmpdir(), "audit-step-gap-"));
  try {
    const result = run([
      "confirm", "--out", gapOut, "--step", "dependency-check", "--",
      "deps/scan-deps.cjs", "--repo", repo, "--out", depsOut, "--advisories",
    ]);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /not a terminal/);
    const gap = JSON.parse(readFileSync(join(gapOut, "coverage-gap.json"), "utf8"));
    assert.equal(gap.declined, true);
    assert.equal(gap.network, false);
    assert.equal(gap.spawn, false);
    assert.equal(gap.coverage, "gap");
    assert.equal(gap.step, "dependency-check");
    assert.throws(() => readFileSync(join(depsOut, "deps.json")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(depsOut, { recursive: true, force: true });
    rmSync(gapOut, { recursive: true, force: true });
  }
});

test("an explicit decline writes a valid coverage-gap report", () => {
  const gapOut = mkdtempSync(join(tmpdir(), "audit-step-decline-"));
  try {
    const result = run(["decline", "--out", gapOut, "--step", "agent-processes", "--reason", "The user declined this step."]);
    assert.equal(result.status, 0, result.stderr);
    const gap = JSON.parse(readFileSync(join(gapOut, "coverage-gap.json"), "utf8"));
    assert.deepEqual(gap, {
      step: "agent-processes",
      declined: true,
      network: false,
      spawn: false,
      coverage: "gap",
      reason: "The user declined this step.",
    });
    assert.match(readFileSync(join(gapOut, "coverage-gap.md"), "utf8"), /Coverage gap: agent-processes/);
  } finally {
    rmSync(gapOut, { recursive: true, force: true });
  }
});

test("parallel commands read their own prompts even when started in the same millisecond", (t) => {
  const work = mkdtempSync(join(tmpdir(), "audit prompts-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  t.mock.method(Date, "now", () => 1700000000000);
  const prompts = ["hunter", "critic", "retry"];
  const commands = prompts.map((prompt) =>
    runner.HARNESSES.command.start({ command: "cat {prompt_file}" }, prompt, work));

  // Delay all reads until the last writer has finished.
  const replies = commands.map(({ cmd, args }) => {
    const result = spawnSync(cmd, args, { cwd: work, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  });
  assert.deepEqual(replies, prompts);
});

test("a terminal confirmation is what allows an agent process to start", () => {
  const repo = gitRepo();
  const packets = join(repo, "packets");
  const replies = join(repo, "replies");
  const gapOut = mkdtempSync(join(tmpdir(), "audit-step-confirmed-gap-"));
  const driver = mkdtempSync(join(tmpdir(), "audit-step-pty-"));
  const agent = join(driver, "agent.sh");
  const program = join(driver, "confirm.py");
  mkdirSync(packets);
  writeFileSync(join(packets, "u001.md"), "instructions\n=== REVIEW DATA ===\ndata\n");
  writeFileSync(agent, "#!/bin/sh\necho '{\"findings\":[]}'\n", { mode: 0o755 });
  writeFileSync(program, `import os, pty, re, sys
buf = b""
typed = False
def master_read(fd):
    global buf, typed
    data = os.read(fd, 1024)
    buf += data
    if not typed and b"Type decline" in buf:
        match = re.search(br"approve ([0-9a-f]{16})", buf)
        if match:
            os.write(fd, b"approve " + match.group(1) + b"\\n")
            typed = True
    return data
status = pty.spawn(sys.argv[1:], master_read)
raise SystemExit(os.waitstatus_to_exitcode(status))
`);
  try {
    const result = spawnSync("python3", [
      program, process.execPath, wrapper, "confirm", "--out", gapOut, "--step", "agent-processes", "--",
      "delegate/run-agents.cjs", "--harness", "command", "--command", `${agent} {prompt_file}`,
      "--packets", packets, "--replies", replies, "--repo", repo, "--marker", "=== REVIEW DATA ===",
    ], { encoding: "utf8", timeout: 20000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(`${result.stdout}\n${result.stderr}`, /user confirmed on this terminal/);
    assert.equal(readFileSync(join(replies, "u001.txt"), "utf8").trim(), "{\"findings\":[]}");
    assert.throws(() => readFileSync(join(gapOut, "coverage-gap.json")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(gapOut, { recursive: true, force: true });
    rmSync(driver, { recursive: true, force: true });
  }
});

test("plan does not approve the dependency check", () => {
  const repo = gitRepo();
  const out = mkdtempSync(join(tmpdir(), "audit-step-plan-"));
  try {
    const result = run(["plan", "--", "deps/scan-deps.cjs", "--repo", repo, "--out", out, "--advisories"]);
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stderr, /Do not pass `--yes`/);
    assert.match(result.stdout, /Ask the user to approve this/);
    assert.throws(() => readFileSync(join(out, "deps.json")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("every host package tells the agent not to pass --yes and to keep a declined audit", () => {
  const output = mkdtempSync(join(tmpdir(), "audit-step-packages-"));
  try {
    const built = buildPluginTargets(output);
    for (const host of hosts) {
      for (const file of instructionFiles) {
        const text = readFileSync(join(built[host].path, file), "utf8");
        assert.match(text, /Do not pass `--yes`/, `${host} ${file}`);
        const instructing = text.split("\n").filter((line) => line.includes("--yes")
          && !line.includes("Do not pass `--yes`")
          && !line.includes("is not approval")
          && !line.includes("rejects `--yes`"));
        assert.deepEqual(instructing, [], `${host} ${file}`);
      }
      const levels = readFileSync(join(built[host].path, "skills/security/references/levels.md"), "utf8");
      assert.match(levels, /scripts\/audit-step\.mjs/, host);
      assert.match(levels, /coverage-gap\.json/, host);
      assert.match(levels, /not a terminal/, host);
      assert.match(levels, /coverage gap/, host);
      assert.equal(readFileSync(join(built[host].path, "skills/security/scripts/audit-step.mjs")).equals(readFileSync(wrapper)), true, host);
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("writeCoverageGap is the declined report", () => {
  const directory = mkdtempSync(join(tmpdir(), "audit-step-gap-helper-"));
  try {
    mkdirSync(directory, { recursive: true });
    const file = writeCoverageGap(directory, "dependency-check", "The user declined this step.");
    assert.equal(file, join(directory, "coverage-gap.json"));
    const gap = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(gap.coverage, "gap");
    assert.equal(gap.network, false);
    assert.equal(gap.spawn, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
