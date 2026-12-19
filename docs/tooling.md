# Tooling and maintenance

## Scheduled dependency audit and updates

Run `bash scripts/dependency-maintenance.sh` to clone the approved `origin/main` into a temporary directory inside this repository, record a dependency audit, and update packages only within the version ranges already declared in `package.json`. The script requires the update to change both `package.json` and `pnpm-lock.yaml`, checks the lockfile, audits again, runs `security-check`, then commits and pushes through the repository's normal pre-commit and pre-push hooks. No changes are pushed when there is nothing to update, only one dependency file changes, or a check fails. A non-fast-forward push fails safely if `main` advanced during the run.

Prefer the versions allowed by dependency declarations and let `pnpm-lock.yaml` preserve the resolved versions. Use `pnpm-workspace.yaml` overrides only when needed, such as temporarily forcing a security fix, and remove them after upstream dependency ranges include a safe release. When changing workspace settings that affect dependency resolution, regenerate and commit the corresponding `pnpm-lock.yaml` as well.

The script always fetches and pushes `https://github.com/ponkansh6/study.git`; it does not use the current checkout as the worktree. It takes a `flock` lock at `.dependency-maintenance.lock` in the repository root to prevent overlapping runs. The lock file is owned by the cron user and restricted to that user's access. The temporary checkout and child-process temporary files are created inside `.dependency-maintenance.XXXXXX` under the repository root and removed when the run ends. For the pre-push schema check, it links the source checkout's `.env.local` into that temporary checkout when the file exists.

To schedule it weekly on Monday at 09:17 JST, set the host cron timezone to JST and add this line with `crontab -e`:

```cron
17 9 * * 1 umask 077; /usr/bin/mkdir -p "$HOME/.local/state/study" && PATH="$HOME/.local/bin:/usr/bin:/bin" /bin/bash /home/shunki/working/study/scripts/dependency-maintenance.sh >>"$HOME/.local/state/study/dependency-maintenance.log" 2>&1 # study-dependency-maintenance
```

The cron user needs non-interactive read/write access to the canonical GitHub repository, Node.js and pnpm versions declared by the project, and the local credentials used by Git hooks. Logs append to `~/.local/state/study/dependency-maintenance.log`.
