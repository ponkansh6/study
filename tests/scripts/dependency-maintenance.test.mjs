// @vitest-environment node
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const test = process.env.VITEST
  ? (await import("vitest")).test
  : (await import("node:test")).default;

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sourceScript = path.join(projectRoot, "scripts/dependency-maintenance.sh");
const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
const realNode = process.execPath;

async function runScenario(mode) {
  const root = await mkdtemp(path.join(os.tmpdir(), "study-maintenance-test-"));
  const source = path.join(root, "source");
  const fixture = path.join(root, "fixture");
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const pushes = path.join(root, "pushes.log");
  const cloneDestLog = path.join(root, "clone-dest.log");
  const tempDirLog = path.join(root, "temp-dirs.log");
  await Promise.all([
    mkdir(path.join(source, "scripts"), { recursive: true }),
    mkdir(fixture),
    mkdir(bin),
    mkdir(home),
  ]);

  const git = (cwd, ...args) => {
    const result = spawnSync(realGit, args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };

  for (const repo of [source, fixture]) {
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Maintenance test");
    git(repo, "config", "user.email", "maintenance-test@example.invalid");
  }

  await writeFile(
    path.join(fixture, "package.json"),
    '{"name":"fixture","dependencies":{"sample":"^1.0.0"}}\n',
  );
  await writeFile(path.join(fixture, "pnpm-lock.yaml"), 'lockfileVersion: "9.0"\n');
  for (const file of [
    ".husky/pre-commit",
    ".husky/pre-push",
    ".husky/_/pre-commit",
    ".husky/_/pre-push",
  ]) {
    const target = path.join(fixture, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "#!/bin/sh\nexit 0\n");
    await chmod(target, 0o755);
  }
  git(fixture, "add", ".");
  git(fixture, "commit", "-m", "chore: seed fixture");
  await copyFile(sourceScript, path.join(source, "scripts/dependency-maintenance.sh"));

  await writeFile(
    path.join(bin, "git"),
    `#!/bin/bash
set -e
if [[ "$1" == clone ]]; then
  args=("$@")
  dest="\${args[-1]}"
  printf '%s\\n' "$dest" > "$CLONE_DEST_LOG"
  args[-2]="$FIXTURE_REPO"
  "$REAL_GIT" "\${args[@]}"
  "$REAL_GIT" -C "$dest" remote set-url origin https://github.com/ponkansh6/study.git
  "$REAL_GIT" -C "$dest" remote set-url --push origin https://github.com/ponkansh6/study.git
  "$REAL_GIT" -C "$dest" config user.name 'Maintenance test'
  "$REAL_GIT" -C "$dest" config user.email maintenance-test@example.invalid
  "$REAL_GIT" -C "$dest" config core.hooksPath .husky/_
  exit 0
fi
if [[ "$1" == push ]]; then
  printf '%s\\n' "$*" >> "$PUSH_LOG"
  exit 0
fi
exec "$REAL_GIT" "$@"
`,
  );
  await writeFile(
    path.join(bin, "pnpm"),
    `#!/bin/bash
set -e
printf '%s\\n' "$TMPDIR" >> "$TMP_DIR_LOG"
case "$1" in
  audit)
    if [[ "$AUDIT_MODE" == invalid ]]; then printf 'not-json\\n'; exit 2; fi
    printf '{"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0}}}\\n'
    exit 0
    ;;
  update)
    case "$UPDATE_MODE" in
      none) ;;
      unexpected) printf 'oops\\n' > unexpected.txt ;;
      normal)
        printf '{"name":"fixture","dependencies":{"sample":"^1.0.0"},"marker":"updated"}\\n' > package.json
        printf 'lockfileVersion: "9.0"\\n# updated\\n' > pnpm-lock.yaml
        ;;
    esac
    ;;
  install) ;;
  run) ;;
  *) exit 90 ;;
esac
`,
  );
  for (const executable of ["git", "pnpm"]) await chmod(path.join(bin, executable), 0o755);

  const result = spawnSync("/bin/bash", [path.join(source, "scripts/dependency-maintenance.sh")], {
    cwd: source,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${path.dirname(realNode)}:${process.env.PATH}`,
      HOME: home,
      REAL_GIT: realGit,
      FIXTURE_REPO: fixture,
      PUSH_LOG: pushes,
      CLONE_DEST_LOG: cloneDestLog,
      TMP_DIR_LOG: tempDirLog,
      AUDIT_MODE: mode.audit ?? "valid",
      UPDATE_MODE: mode.update ?? "none",
    },
  });
  const pushText = await readFile(pushes, "utf8").catch(() => "");
  const cloneDest = (await readFile(cloneDestLog, "utf8").catch(() => "")).trim();
  const tempDirs = (await readFile(tempDirLog, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean);
  let lockExists = false;
  try {
    await access(path.join(source, ".dependency-maintenance.lock"));
    lockExists = true;
  } catch {}
  let cloneDestExists = false;
  let cloneWorkdirExists = false;
  if (cloneDest) {
    try {
      await access(cloneDest);
      cloneDestExists = true;
    } catch {}
    try {
      await access(path.dirname(cloneDest));
      cloneWorkdirExists = true;
    } catch {}
  }
  await rm(root, { recursive: true, force: true });
  return {
    ...result,
    pushText,
    cloneDest,
    cloneDestExists,
    cloneWorkdirExists,
    lockExists,
    tempDirs,
    source,
  };
}

test("does not push when no compatible updates are available", async () => {
  const result = await runScenario({ update: "none" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.pushText, "");
  const cloneRelativePath = path.relative(result.source, result.cloneDest);
  assert.ok(
    cloneRelativePath && !cloneRelativePath.startsWith("..") && !path.isAbsolute(cloneRelativePath),
  );
  assert.equal(result.cloneDestExists, false);
  assert.equal(result.cloneWorkdirExists, false);
  assert.equal(result.lockExists, true);
  assert.ok(result.tempDirs.length > 0);
  for (const tempDir of result.tempDirs) {
    const relativePath = path.relative(result.source, tempDir);
    assert.ok(relativePath && !relativePath.startsWith("..") && !path.isAbsolute(relativePath));
  }
});

test("stops on malformed audit output before attempting an update or push", async () => {
  const result = await runScenario({ audit: "invalid", update: "normal" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /audit/);
  assert.equal(result.pushText, "");
});

test("rejects files outside the dependency manifests and never pushes them", async () => {
  const result = await runScenario({ update: "unexpected" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unexpected/);
  assert.equal(result.pushText, "");
});

test("commits and pushes compatible manifest updates through origin", async () => {
  const result = await runScenario({ update: "normal" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.pushText, /^push origin main\n$/);
});
