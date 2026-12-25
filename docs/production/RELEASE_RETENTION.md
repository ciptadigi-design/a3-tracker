# Release retention, storage preflight and partial-release recovery

Implemented by `scripts/deployment/release-maintenance.sh` and wired into
`.github/workflows/deploy-production.yml`. Tests: `scripts/deployment/release-maintenance.test.mjs`
(temporary fixtures only - never a real Production path).

## Why
Two Production incidents: a Hostinger *account* file-count quota hit after 53 releases piled up
(~8,400 files / ~91 MB each, no retention), and a failed deploy that left a partial release which then
blocked retries. `df` shows the physical filesystem, **not** the account quota, so free space alone is
never treated as proof the quota is fine.

## Release state metadata
Each release carries `releases/<sha>/.a3-release-state` (key=value, written atomically):
`state` (`in_progress` | `success` | `failed`), `target_sha`, `run_id`, `run_attempt`, `created_at`,
`updated_at`, `completed_epoch`, `previous_sha` (the release that was active before - the rollback target).

* `in_progress` is written right after the release directory is created.
* `success` is written **only** by `mark-success`, after every gate passed, activation succeeded,
  `/api/v1/health` is `ok` with the database `reachable`, `/api/v1/version` reports the exact target SHA, and the
  release is the one `current` points at.
* `failed` is written on a failed attempt, but never for the active release.
* A missing, malformed, symlinked or mismatched file (wrong `target_sha`, success without `completed_epoch`) means
  **unknown**. Directory mtime is never used.

## Retention policy
Default: keep **5 successful releases including the active one**. Runs automatically as the last deploy step, only
after verified health and exact-SHA match, while holding the deployment lock.

Always protected, even beyond the count (safety beats the count): the active release; the release recorded as the
active release's `previous_sha` (rollback target); any release a symlink points at. Never deleted: `unknown`
(legacy) releases, `in_progress`/`failed` partials of other SHAs, unexpected names, symlinks, and anything
outside `.../a3-production-app/releases`. `shared/`, `backups/`, `runtimes/` (including the superseded Python
runtime), `.env`, uploads and logs are outside the script's reach. Each candidate is re-validated immediately before
`rm -rf -- <canonical path>` (never a wildcard; `rm` does not follow symlinks).

If cleanup fails or is skipped the deployment is **not** failed or rolled back: a GitHub Actions warning is emitted
and `RETENTION_STATUS` is reported separately (`OK`, `PARTIAL_FAILURE`, `FAILED_EXIT_n`, `SKIPPED_...`).

## Legacy releases
Releases deployed before this feature have no state file, so they are `unknown` and are preserved. The release
count therefore stays above 5 until enough *new* successful releases exist; that is expected. A legacy release may be
classified only with real evidence (e.g. a successful `deploy-production.yml` run whose log shows
`DEPLOYED_SHA=<sha>`), by an operator running `state-write <app_root> <sha> success source=legacy-evidence evidence=run:<id>`.
Never classify by name or age.

## Storage preflight
Runs before anything is created or uploaded. Reports filesystem free MB/inodes, release count, partial releases,
and a measured estimate (files/MB of the active release). `ACCOUNT_QUOTA_STATUS=UNKNOWN` when no quota tool is
available - no threshold is invented. It fails early only on a *verified* filesystem shortfall
(free < max(512 MB, 2x one release)). Defaults are overridable with `--min-free-mb` / `--min-free-inodes`.
It never deletes anything.

## Partial-release recovery
If `releases/<sha>` already exists for the requested SHA, the workflow removes it only when its metadata proves it is
a `failed` (or abandoned `in_progress`) attempt for that exact SHA **and** it is not active, rollback-protected,
symlink-referenced, a symlink itself, outside `releases/`, and this run holds the deployment lock. Anything else
(success, active, unknown/no metadata, other owner) stays fail-closed and needs manual review.

## Concurrency
GitHub: workflow `concurrency: production-deploy` (cancel-in-progress false) is shared by deploy and the production
maintenance workflows; CI workflows are not serialized. GitHub keeps one running and **one pending** run - a third
dispatch cancels the pending one, so wait for a deploy to finish before dispatching another.
Host: `<app_root>/.deploy.lock` (atomic `mkdir`, owner file) is acquired before any host mutation and released in an
`always()` step, only by its owner. A lock older than 3 h is reported but **never auto-removed**; if no deployment is
running, delete it by hand after review. Manual `rollback-release.sh` does not take this lock - do not run it during
a deployment.

## Manual dry run
```
ssh <host> bash -s -- retain /home/<user>/a3-production-app 5 < scripts/deployment/release-maintenance.sh
```
(no `--apply` = dry run: active, protected, successful, obsolete candidates, unknown releases, recoverable files/MB).
Apply requires `--apply --verified-sha <active sha> --lock-owner <owner>` and a held lock.

## Rollback preservation
`previous_sha` is recorded at deploy time and protected while its successor is active, so `rollback-release.sh`
always has its target. The older `prune-old-releases.sh` (mtime-based) is superseded by this flow and should not
be run together with it.

## Cleanup failures
Read the `Release retention` step log; fix the cause (permissions, lock) and re-run the dry run, then re-run apply by
hand with the lock. Nothing in a failed cleanup affects the running release.
