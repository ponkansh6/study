#!/usr/bin/env bash
set -Eeuo pipefail

readonly APPROVED_REMOTE='https://github.com/ponkansh6/study.git'
readonly BRANCH='main'
readonly PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log() {
  printf '[dependency-maintenance] %s\n' "$*"
}

fail() {
  log "ERROR: $*" >&2
  exit 1
}

for required in git flock timeout node pnpm; do
  command -v "$required" >/dev/null || fail "$required is required"
done

export PATH="${HOME:?}/.local/bin:${PATH}"
export GIT_TERMINAL_PROMPT=0
export CI=true

umask 077
lock_file="$PROJECT_ROOT/.dependency-maintenance.lock"
[[ ! -L "$lock_file" ]] || fail 'the maintenance lock file must not be a symlink'
touch -- "$lock_file"
[[ "$(stat -c '%u' -- "$lock_file")" == "$(id -u)" ]] || fail 'the maintenance lock file must be owned by the current user'
chmod 600 -- "$lock_file"
exec 9>"$lock_file"
flock -n 9 || fail 'another maintenance run is already active'

work_dir="$(mktemp -d "$PROJECT_ROOT/.dependency-maintenance.XXXXXX")"
trap 'rm -rf -- "$work_dir"' EXIT
mkdir -m 700 -- "$work_dir/tmp"
export TMPDIR="$work_dir/tmp" TMP="$work_dir/tmp" TEMP="$work_dir/tmp"

log "Cloning the approved repository branch $BRANCH"
git clone --quiet --single-branch --branch "$BRANCH" "$APPROVED_REMOTE" "$work_dir/repo"
cd "$work_dir/repo"

fetch_url="$(git remote get-url origin)"
push_url="$(git remote get-url --push origin)"
[[ "$fetch_url" == "$APPROVED_REMOTE" && "$push_url" == "$APPROVED_REMOTE" ]] || \
  fail 'temporary clone fetch and push URLs must match the approved origin'

audit_report() {
  node - "$1" "$2" <<'NODE'
const fs = require('node:fs');
const [file, statusText] = process.argv.slice(2);
let report;
try {
  report = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {
  console.error('[dependency-maintenance] audit returned invalid JSON');
  process.exit(2);
}
const counts = report?.metadata?.vulnerabilities;
if (!counts || !['info', 'low', 'moderate', 'high', 'critical'].every((key) => Number.isInteger(counts[key]))) {
  console.error('[dependency-maintenance] audit JSON did not include vulnerability counts');
  process.exit(2);
}
const status = Number(statusText);
if (![0, 1].includes(status)) {
  console.error(`[dependency-maintenance] audit command failed with exit code ${status}`);
  process.exit(2);
}
const total = counts.info + counts.low + counts.moderate + counts.high + counts.critical;
console.log(`[dependency-maintenance] audit findings: ${total} total, ${counts.high} high, ${counts.critical} critical`);
NODE
}

run_audit() {
  local label="$1" report="$work_dir/audit-$1.json" status=0
  log "Running $label dependency audit"
  timeout 30s pnpm audit --json >"$report" 2>/dev/null || status=$?
  [[ "$status" -eq 0 || "$status" -eq 1 ]] || fail "$label audit failed or timed out (exit $status)"
  audit_report "$report" "$status" || fail "$label audit could not be verified"
}

run_audit before-update
log 'Updating dependencies within the existing package.json ranges'
timeout 10m pnpm update

git diff --check || fail 'dependency update produced whitespace errors'
mapfile -t changed_files < <({ git diff --name-only; git ls-files --others --exclude-standard; } | sort -u)
for file in "${changed_files[@]}"; do
  [[ "$file" == 'package.json' || "$file" == 'pnpm-lock.yaml' ]] || fail "unexpected update output: $file"
done

if ((${#changed_files[@]} == 0)); then
  log 'No compatible dependency updates are available'
  exit 0
fi

[[ " ${changed_files[*]} " == *' package.json '* && " ${changed_files[*]} " == *' pnpm-lock.yaml '* ]] || \
  fail 'dependency update must change both package.json and pnpm-lock.yaml; refusing a partial update'

[[ -f package.json && -f pnpm-lock.yaml ]] || fail 'package.json or pnpm-lock.yaml is missing'
log 'Installing the updated dependency tree from the frozen lockfile'
timeout 10m pnpm install --frozen-lockfile

hooks_path="$(git config --get core.hooksPath || true)"
[[ "$hooks_path" == '.husky/_' ]] || fail 'Husky hooks are not configured in the temporary clone'
[[ -x .husky/_/pre-commit && -x .husky/_/pre-push ]] || fail 'Husky Git hook shims are unavailable'
[[ -f .husky/pre-commit && -f .husky/pre-push ]] || fail 'project Git hooks are unavailable'

run_audit after-update
log 'Running the repository security gate'
pnpm run security-check

git add -- package.json pnpm-lock.yaml
git diff --cached --check || fail 'staged dependency changes contain whitespace errors'
git diff --cached --quiet && { log 'No dependency changes remain after installation'; exit 0; }

log 'Committing through the repository pre-commit hook'
git commit -m 'chore(deps): update compatible dependencies'

if [[ -f "$PROJECT_ROOT/.env.local" ]]; then
  ln -s "$PROJECT_ROOT/.env.local" .env.local
fi

log "Pushing through repository pre-push checks to origin/$BRANCH"
git push origin "$BRANCH"
log "Dependency update passed repository hooks and was pushed to origin/$BRANCH"
