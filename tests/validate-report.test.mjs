import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildPluginTargets } from "../scripts/build-plugin-targets.mjs";
import { defaultRoot } from "../scripts/validate-plugin.mjs";
import { canonicalCoverageId } from "../skills/security/references/validate-coverage-ledger.cjs";
import { validateReport } from "../scripts/validate-report.mjs";

function source(kind = "sink", file = "src/handler.js", line = 10) {
  return { kind, file, line, scope: "handle", description: "Attacker data reaches the operation." };
}

function evidence(file = "src/handler.js", line = 12) {
  return { file, line, description: "The handler writes the record without an ownership check." };
}

function confirmed(reachability = "reachable — the public route calls the handler with the caller's identifier.") {
  return {
    verdict: "confirmed",
    fingerprint: "src-handler-missing-check",
    title: "Missing ownership check",
    description: `An attacker can change another user's record.\nAbuse path: An unprivileged caller submits another user's identifier.\nReachability: ${reachability}`,
    root_cause: "handle omits the ownership check before writing the record.",
    intended_behavior: "Only the record owner can change it.",
    trace: [source()],
    evidence: [evidence()],
    conditions: [],
    execution: {
      attacker_perspective: "An unprivileged remote user with their own account.",
      payloads: ["An identifier owned by another user."],
      instructions: ["Submit the identifier through the public operation."],
      observed_result: "The other user's record changes.",
    },
    remediation: { strategy: "Check ownership before the write." },
    severity: {
      likelihood: { score: "medium", reason: "The operation is directly reachable." },
      impact: { score: "medium", reason: "The attacker changes one protected record." },
      overall_severity: "medium",
    },
    confidence: { score: "high", reason: "The source path is present in the diff." },
  };
}

function needsValidation(reachability = "insufficient — the deployment config that would block this route is not in the repository.") {
  return {
    verdict: "needs_validation",
    fingerprint: "src-parser-size",
    title: "Unchecked parsed size",
    description: `A parsed size may reach an allocation.\nAbuse path: A caller can submit a size the allocator does not cap.\nReachability: ${reachability}`,
    claimed_root_cause: "parse_size may pass an unbounded value to allocate.",
    trace: [source("entrypoint", "src/parse.js", 4)],
    evidence: [evidence("src/parse.js", 8)],
    blockers: ["The generated parser source is absent from this checkout."],
    validation_plan: { local: "Generate the parser and submit one oversized input in a sandbox." },
  };
}

function rejected() {
  return {
    verdict: "rejected",
    fingerprint: "src-query-bound",
    title: "Suspected query concatenation",
    description: "A query looked concatenated.\nAbuse path: A caller could change the SQL sent to the database.\nReachability: not_reachable — the query uses a bound parameter and the role cannot reach the table.",
    claimed_root_cause: "The query string was built from request data.",
    trace: [source("sink", "src/query.js", 3)],
    evidence: [evidence("src/query.js", 5)],
    reason: "The value is passed as a bound parameter.",
  };
}

test("a schema-valid report passes only when verdicts match reachability", () => {
  assert.deepEqual(validateReport([confirmed()]), []);
  assert.deepEqual(validateReport([]), []);
  assert.deepEqual(validateReport([needsValidation(), rejected()].sort((left, right) => left.fingerprint < right.fingerprint ? -1 : 1)).filter((error) => error.includes("sorted")), []);
  const ordered = [needsValidation(), rejected()].sort((left, right) => left.fingerprint < right.fingerprint ? -1 : 1);
  assert.deepEqual(validateReport(ordered), []);
});

test("needs_validation is not accepted as confirmed", () => {
  const upgraded = confirmed("insufficient — the gateway config is not in this repository.");
  const errors = validateReport([upgraded]);
  assert.ok(errors.some((error) => /do not round needs_validation up to confirmed/i.test(error)), errors.join("\n"));
});

test("a confirmed finding without an abuse path fails closed", () => {
  const finding = confirmed();
  finding.description = "Reachability: reachable — the route is public, but the abuse path line was omitted.";
  const errors = validateReport([finding]);
  assert.ok(errors.some((error) => /Abuse path/.test(error)), errors.join("\n"));
});

test("the report CLI rejects invalid JSON and accepts a validated file", () => {
  const directory = mkdtempSync(join(tmpdir(), "security-report-"));
  try {
    const invalid = join(directory, "broken.json");
    writeFileSync(invalid, "{");
    const broken = spawnSync(process.execPath, ["scripts/validate-report.mjs", invalid], { cwd: defaultRoot, encoding: "utf8" });
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /not JSON/);

    const valid = join(directory, "findings.json");
    writeFileSync(valid, `${JSON.stringify([confirmed()], null, 2)}\n`);
    const passed = spawnSync(process.execPath, ["scripts/validate-report.mjs", valid], { cwd: defaultRoot, encoding: "utf8" });
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /PASS: 1 findings valid/);

    const link = join(directory, "linked.json");
    symlinkSync(valid, link);
    const linked = spawnSync(process.execPath, ["scripts/validate-report.mjs", link], { cwd: defaultRoot, encoding: "utf8" });
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /regular file/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the packaged report CLI requires one reachability statement for each verdict", () => {
  const directory = mkdtempSync(join(tmpdir(), "security-packaged-report-"));
  try {
    const { codex } = buildPluginTargets(join(directory, "packages"));
    const validator = realpathSync(join(codex.path, "skills/security/scripts/validate-report.mjs"));
    const report = join(directory, "findings.json");
    const findings = [confirmed(), needsValidation(), rejected()];
    const validate = (script = validator) => {
      writeFileSync(report, JSON.stringify(findings));
      return spawnSync(process.execPath, [script, report], { cwd: directory, encoding: "utf8" });
    };

    const valid = validate();
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /PASS: 3 findings valid/);

    const original = findings[2].description;
    for (const extra of [
      "Reachability: reachable — The public route concatenates the input.",
      original.split("\n").at(-1),
      "Reachability: status unclear",
    ]) {
      findings[2].description = `${original}\n${extra}`;
      const invalid = validate();
      assert.equal(invalid.status, 1, `Accepted an extra line: ${extra}`);
      assert.match(invalid.stderr, /exactly one Reachability line/);
    }

    const alias = join(directory, "validate-report.mjs");
    symlinkSync(validator, alias);
    const invalidThroughAlias = validate(alias);
    assert.equal(invalidThroughAlias.status, 1);
    assert.match(invalidThroughAlias.stderr, /exactly one Reachability line/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function reportRun(t) {
  const directory = mkdtempSync(join(tmpdir(), "security report "));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = (name, value) => writeFileSync(join(directory, name),
    typeof value === "string" ? value : JSON.stringify(value));
  const run = (phase, level, script = join(defaultRoot, "scripts/validate-report.mjs")) =>
    spawnSync(process.execPath, [script, phase, level, directory], { cwd: directory, encoding: "utf8" });
  const prepare = (level, script) => {
    const result = run("--prepare", level, script);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^<!-- geldmacher-security:(review|audit):sha256:[a-f0-9]{64} -->\n$/);
    return result.stdout.trimEnd();
  };
  const incomplete = (phase, level, reason) => {
    const result = run(phase, level);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^INCOMPLETE:/);
    assert.match(result.stderr, reason);
  };
  return { directory, write, run, prepare, incomplete };
}

function coverageUnit(fingerprints = []) {
  const refs = {
    surface: "src/handler.js#handle",
    boundary: "src/handler.js#owner",
    subsystem: "src",
    attack_class: "ATTACK-CLASSES.md#Access control",
  };
  const paths = ["src/handler.js"];
  return {
    coverage_id: canonicalCoverageId(refs), canonical_refs: refs,
    surface: "Handler", boundary: "Object ownership", subsystem: "API", attack_class: "Access control",
    starting_paths: paths, ordinary_attack_class_block: refs.attack_class,
    selected_companion_blocks: [], excluded_blocks: [], prior_status: "new", attempts: [], wave: 1,
    status: fingerprints.length ? "candidate" : "covered", agent_id: "hunter-1", reviewed_paths: paths,
    local_checks: [{
      agent_id: "hunter-1", reviewed_paths: paths, invariant: "Check ownership.",
      method: "source", result: "Checked the handler source.", artifact: null,
    }],
    result_fingerprints: fingerprints, unresolved: [],
  };
}

function auditMetadata() {
  return {
    run_id: "run-1", run_status: "complete", repo: "example", target: "/src/example",
    source_ref: "abc1234 clean", profile: "standard", scope_paths: ["."],
    budget: null, execution_policy: "sandboxed-source-and-local-only",
    selected_companion_files: [], prior_run_paths: [],
    shared_file_owners: { "findings.json": "parent", "coverage-ledger.json": "parent" },
  };
}

test("two reviews with identical empty findings need distinct run markers", t => {
  const { write, prepare, run, incomplete } = reportRun(t);
  write("findings.json", []);
  incomplete("--prepare", "review", /run-metadata/);
  write("run-metadata.json", { run_id: " " });
  incomplete("--prepare", "review", /run_id/);
  write("run-metadata.json", { run_id: "first" });
  const first = prepare("review");
  write("security-summary.md", `First review.\n${first}`);
  assert.equal(run("--final", "review").status, 0);
  write("run-metadata.json", { run_id: "second" });
  const second = prepare("review");
  assert.notEqual(first, second);
  incomplete("--final", "review", /stale/);
  write("security-summary.md", `Second review.\n${second}`);
  assert.equal(run("--final", "review").status, 0);
});

test("a complete flag alone cannot finalize an audit with missing scope or conflicting state", t => {
  const { write, prepare, incomplete, run } = reportRun(t);
  const metadata = auditMetadata();
  write("findings.json", []);
  write("coverage-ledger.json", [coverageUnit()]);
  write("run-metadata.json", { run_id: "run-1", run_status: "complete" });
  incomplete("--prepare", "audit", /run-metadata/);
  for (const field of Object.keys(metadata)) {
    const partial = { ...metadata };
    delete partial[field];
    write("run-metadata.json", partial);
    incomplete("--prepare", "audit", new RegExp(field));
  }
  for (const [field, value] of [
    ["repo", " "], ["target", "relative"], ["source_ref", ""], ["profile", "unknown"],
    ["scope_paths", []], ["scope_paths", [" "]], ["budget", 0], ["execution_policy", "other"],
    ["selected_companion_files", "file"], ["prior_run_paths", [null]], ["shared_file_owners", {}],
  ]) {
    write("run-metadata.json", { ...metadata, [field]: value });
    incomplete("--prepare", "audit", new RegExp(field));
  }
  for (const [profile, minimum] of [["quick", 6], ["standard", 7], ["deep", 7]]) {
    write("run-metadata.json", { ...metadata, profile, budget: minimum - 1 });
    incomplete("--prepare", "audit", /budget/);
    write("run-metadata.json", { ...metadata, profile, budget: minimum });
    prepare("audit");
  }
  write("run-metadata.json", metadata);
  write("coverage-ledger.json", []);
  incomplete("--prepare", "audit", /coverage-ledger/);
  write("coverage-ledger.json", [{ ...coverageUnit(), status: "deferred", agent_id: null,
    reviewed_paths: [], local_checks: [], unresolved: ["No capacity for this unit."] }]);
  incomplete("--prepare", "audit", /no reviewed paths/);
  write("coverage-ledger.json", [coverageUnit()]);
  write("security-summary.md", `No findings within scope.\n${prepare("audit")}`);
  assert.equal(run("--final", "audit").status, 0);
  write("run-metadata.json", { ...metadata, incomplete_reason: "budget_cannot_fund_reconnaissance_and_reserves" });
  for (const phase of ["--prepare", "--final"]) incomplete(phase, "audit", /incomplete_reason/);
});

test("review binds a single summary footer to validated input, including a zero-finding report", t => {
  const { directory, write, run, prepare, incomplete } = reportRun(t);
  write("findings.json", []);
  write("run-metadata.json", { run_id: "run-1" });
  const marker = prepare("review");
  assert.deepEqual(readdirSync(directory).sort(), ["findings.json", "run-metadata.json"]);
  incomplete("--final", "review", /security-summary/);
  write("security-summary.md", marker);
  incomplete("--final", "review", /readable summary/);
  write("security-summary.md", `<!-- placeholder only -->\n${marker}`);
  incomplete("--final", "review", /readable summary/);
  write("security-summary.md", `No findings.\n${marker}\n${marker}`);
  incomplete("--final", "review", /duplicate/);
  write("security-summary.md", `No findings. Scope was limited.\r\n${marker}\r\n`);
  assert.equal(run("--final", "review").status, 0);
  write("findings.json", [confirmed()]);
  incomplete("--final", "review", /stale/);
  const updated = prepare("review");
  assert.notEqual(updated, marker);
  write("security-summary.md", `One confirmed finding.\n${updated}\n`);
  assert.equal(run("--final", "review").status, 0);
  write("findings.json", [confirmed("insufficient — evidence missing")]);
  for (const phase of ["--prepare", "--final"]) incomplete(phase, "review", /Reachability/);
});

test("report phases reject unsafe inputs, bad JSON and unsupported levels", t => {
  const { directory, write, run, prepare, incomplete } = reportRun(t);
  write("run-metadata.json", { run_id: "run-1" });
  write("findings.json", "invalid private example");
  incomplete("--prepare", "review", /invalid JSON/);
  assert.doesNotMatch(run("--prepare", "review").stderr, /private example/);
  write("findings.json", []);
  write("other.md", `Summary\n${prepare("review")}`);
  symlinkSync(join(directory, "other.md"), join(directory, "security-summary.md"));
  incomplete("--final", "review", /regular/);
  write("findings.json", " ".repeat(5 * 1024 * 1024) + "[]");
  incomplete("--prepare", "review", /5 MiB/);
  assert.match(run("--prepare", "quick").stderr, /Usage/);
  assert.match(run("--unknown", "audit").stderr, /Usage/);
});

test("audit checks current run, final dispositions and ledger on both passes", t => {
  const { write, run, prepare, incomplete } = reportRun(t);
  const results = [confirmed(), needsValidation(), rejected()];
  const metadata = auditMetadata();
  const unit = coverageUnit(results.map(row => row.fingerprint));
  write("findings.json", results);
  incomplete("--prepare", "audit", /run-metadata/);
  write("run-metadata.json", metadata);
  incomplete("--prepare", "audit", /coverage-ledger/);
  write("coverage-ledger.json", [unit]);
  const marker = prepare("audit");
  write("security-summary.md", `Audit results.\n${marker}\n`);
  assert.equal(run("--final", "audit").status, 0);
  incomplete("--final", "review", /stale/);
  write("run-metadata.json", { ...metadata, run_id: "run-2" });
  incomplete("--final", "audit", /stale/);
  for (const run_status of ["in_progress", "incomplete"]) {
    write("run-metadata.json", { ...metadata, run_status });
    incomplete("--final", "audit", /complete/);
  }
  write("run-metadata.json", metadata);
  write("coverage-ledger.json", [{ ...unit, surface: "Another handler" }]);
  incomplete("--final", "audit", /stale/);
  write("coverage-ledger.json", [{}]);
  incomplete("--final", "audit", /failed validation/);
  write("coverage-ledger.json", [{ ...unit, unresolved: ["Verification outstanding."] }]);
  incomplete("--prepare", "audit", /unresolved/);
  write("coverage-ledger.json", [coverageUnit(["other", "same", "size"])]);
  incomplete("--final", "audit", /fingerprint/);
  write("coverage-ledger.json", [coverageUnit()]);
  incomplete("--prepare", "audit", /fingerprint/);
  write("findings.json", []);
  write("coverage-ledger.json", [unit]);
  incomplete("--final", "audit", /fingerprint/);
  for (const status of ["planned", "in_progress"]) {
    const agent_id = status === "planned" ? null : "hunter-1";
    write("coverage-ledger.json", [{ ...coverageUnit(), status, agent_id, reviewed_paths: [], local_checks: [] }]);
    incomplete("--prepare", "audit", /unfinished units/);
  }
  write("coverage-ledger.json", [coverageUnit()]);
  write("security-summary.md", `No findings within scope.\n${prepare("audit")}`);
  assert.equal(run("--final", "audit").status, 0);
});

test("all built report CLIs accept the same review and audit markers outside the source tree", t => {
  const { directory, write, prepare, run } = reportRun(t);
  const built = buildPluginTargets(join(directory, "packages"));
  write("findings.json", []);
  write("coverage-ledger.json", [coverageUnit()]);
  for (const level of ["review", "audit"]) {
    write("run-metadata.json", level === "audit" ? auditMetadata() : { run_id: "review-1" });
    const marker = prepare(level);
    write("security-summary.md", `Nothing found within scope.\n${marker}\n`);
    for (const target of ["cursor", "opencode", "agent-plugins", "codex"]) {
      const cli = join(built[target].path, "skills/security/scripts/validate-report.mjs");
      assert.equal(prepare(level, cli), marker, target);
      const result = run("--final", level, cli);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /PASS:/);
    }
  }
});
