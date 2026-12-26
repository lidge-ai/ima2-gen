import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { spawnNpmSync } from "../scripts/npm-subprocess.mjs";

const fast = parse(readFileSync(".github/workflows/pr-fast.yml", "utf8")).jobs.fast;

test("PR backend allows the measured 305s suite to finish within a bounded job", () => {
  const suite = fast.steps.filter((step) => step.run === "npm test");
  assert.equal(suite.length, 1);
  const [step] = suite;
  assert.equal(step.if, undefined);
  assert.ok(!step["continue-on-error"]);
  assert.ok(step["timeout-minutes"] * 60 > 305);
  assert.ok(step["timeout-minutes"] < fast["timeout-minutes"]);
});

function writeLock(dir: string, peerVersion?: string) {
  const peer = "google-auth-library";
  const dependencies = { openai: "7.43.0", ...(peerVersion && { [peer]: peerVersion }) };
  const root = { name: "peer-probe", version: "1.0.0", dependencies };
  const packages = {
    "": root,
    "node_modules/openai": {
      version: "7.43.0",
      peerDependencies: { [peer]: ">=9.15.1 <11" },
      peerDependenciesMeta: { [peer]: { optional: true } },
    },
    ...(peerVersion && { ["node_modules/" + peer]: { version: peerVersion } }),
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(root));
  const lock = JSON.stringify({ lockfileVersion: 3, requires: true, packages });
  writeFileSync(join(dir, "package-lock.json"), lock);
  return lock;
}

for (const prefix of [[], ["--prefix", "ui"]]) {
  const project = prefix[1] ?? ".";
  test("PR gate detects an incompatible optional peer in " + project + "/package-lock.json", (t) => {
    const args = [...prefix, "ls", "--all", "--package-lock-only"];
    const command = ["npm", ...args].join(" ");
    const index = fast.steps.findIndex((step) => step.run === command);
    assert.ok(index > fast.steps.findIndex((step) => step.name === "Pin npm"));
    assert.ok(index < fast.steps.findIndex((step) => step.run === "npm ci"));
    assert.equal(fast.steps[index].if, undefined);
    assert.ok(!fast.steps[index]["continue-on-error"]);

    const cwd = mkdtempSync(join(tmpdir(), "ima2-lock-peers-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const dir = join(cwd, project);
    mkdirSync(dir, { recursive: true });
    for (const version of [undefined, "10.5.0", "11.3.1"]) {
      const lock = writeLock(dir, version);
      const result = spawnNpmSync(args, {
        cwd, encoding: "utf8", timeout: 15_000,
        env: { ...process.env, npm_config_cache: join(cwd, "cache"), npm_config_offline: "true" },
      });
      assert.ifError(result.error);
      assert.equal(result.status, version === "11.3.1" ? 1 : 0, String(result.stderr));
      if (version === "11.3.1") assert.match(String(result.stdout), /google-auth-library@11\.3\.1.*invalid/);
      assert.equal(readFileSync(join(dir, "package-lock.json"), "utf8"), lock);
    }
  });
}

test("Nix prepares an indexed source snapshot and isolated test tools before emitting builds", () => {
  const nix = readFileSync("nix/tests.nix", "utf8");
  const inputs = nix.match(/nativeBuildInputs\s*=\s*\[([^\]]+)\]/)?.[1].trim().split(/\s+/);
  for (const tool of ["nodejs", "git", "python3"]) assert.ok(inputs?.includes(tool), tool);
  assert.match(nix, /substituteInPlace tests\/_agyArtifactFixture\.ts\s+\\\s+--replace-fail "\/usr\/bin\/mkfifo" "\$\{coreutils\}\/bin\/mkfifo"/);
  assert.match(nix, /export TMPDIR="\$TMPDIR\/[^"]+"/);
  assert.doesNotMatch(nix, /required-units/);
  assert.match(nix, /bash nix\/restore-test-history\.sh[\s\S]*substituteInPlace[\s\S]*ln -s [^\n]*node_modules[\s\S]*npm test/);
  const check = readFileSync("nix/check.sh", "utf8");
  const restore = readFileSync("nix/restore-test-history.sh", "utf8");
  assert.doesNotMatch(check + restore, /required-units|git commit/);
  assert.match(check, /git diff --quiet "\$head" --/);
  assert.match(check, /git archive "\$head"[\s\S]*git rev-list "\$head" \| git pack-objects --stdout/);
  assert.match(restore, /git index-pack --stdin[\s\S]*git write-tree.*git rev-parse .*\^\{tree\}/);
  const steps = parse(readFileSync(".github/workflows/nix.yml", "utf8")).jobs["flake-check"].steps;
  assert.equal(steps[0].with["fetch-depth"], 0);
  assert.equal(steps[0].with["persist-credentials"], false);
  assert.ok(steps.some((step) => step.run === "bash nix/check.sh" && !step.if && !step["continue-on-error"]));
});
