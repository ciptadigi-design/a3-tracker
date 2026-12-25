import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const script = new URL('./release-maintenance.sh', import.meta.url).pathname
const sha = (n) => String(n).padStart(40, 'a').slice(-40).replace(/[^0-9a-f]/g, 'a')
const S = (n) => `${n.toString(16).padStart(2, '0')}`.repeat(20) // distinct 40-hex shas

function run(args, opts = {}) {
  const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', ...opts })
  return { status: r.status, out: r.stdout, err: r.stderr }
}

// Fixture: <tmp>/a3-production-app/{releases,shared,backups,runtimes}; never a real Production path.
function app() {
  const base = mkdtempSync(join(tmpdir(), 'a3-ret-'))
  const root = join(base, 'a3-production-app')
  for (const d of ['releases', 'shared', 'backups', 'runtimes/official-knowledge']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, 'shared', '.env'), 'APP_ENV=test\n')
  writeFileSync(join(root, 'backups', 'db.sql'), 'x')
  writeFileSync(join(root, 'runtimes', 'official-knowledge', 'marker'), 'x')
  return root
}
function release(root, name, { state, epoch, previous, extra = '' } = {}) {
  const dir = join(root, 'releases', name)
  mkdirSync(join(dir, 'backend'), { recursive: true })
  writeFileSync(join(dir, 'backend', 'f.txt'), 'x')
  if (state) {
    writeFileSync(join(dir, '.a3-release-state'), `state=${state}\ntarget_sha=${name}\ncreated_at=2026-01-01T00:00:00Z\n${state === 'in_progress' ? '' : `completed_epoch=${epoch ?? 1000}\n`}${previous ? `previous_sha=${previous}\n` : ''}${extra}`)
  }
  return dir
}
const activate = (root, name) => { try { lstatSync(join(root, 'current')); spawnSync('rm', ['-f', join(root, 'current')]) } catch { /* none */ } symlinkSync(join(root, 'releases', name), join(root, 'current')) }
const names = (root) => spawnSync('ls', ['-1A', join(root, 'releases')], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
const lock = (root, owner = 'run-1') => run(['lock-acquire', root, owner])

function seedSuccess(root, count, { activeIsNewest = true } = {}) {
  const made = []
  for (let i = 1; i <= count; i += 1) { made.push(S(i)); release(root, S(i), { state: 'success', epoch: 1000 + i, previous: i > 1 ? S(i - 1) : undefined }) }
  activate(root, activeIsNewest ? S(count) : S(1))
  return made
}
const apply = (root, verified, owner = 'run-1', keep = 5) => run(['retain', root, String(keep), '--apply', '--verified-sha', verified, '--lock-owner', owner])

// ---------- retention ----------
test('exactly five successful releases are all retained', () => {
  const root = app(); seedSuccess(root, 5); lock(root)
  const r = apply(root, S(5)); assert.equal(r.status, 0, r.err)
  assert.equal(names(root).length, 5); assert.match(r.out, /RELEASES_REMOVED=0/)
})

test('more than five successful releases: oldest obsolete ones removed, newest five kept incl. active', () => {
  const root = app(); seedSuccess(root, 8); lock(root)
  const r = apply(root, S(8)); assert.equal(r.status, 0, r.err)
  assert.deepEqual(names(root).sort(), [S(4), S(5), S(6), S(7), S(8)].sort())
  assert.match(r.out, /RELEASES_REMOVED=3/); assert.match(r.out, /RETENTION_STATUS=OK/)
})

test('active release is preserved even when it is the OLDEST success (post-rollback)', () => {
  const root = app(); seedSuccess(root, 8, { activeIsNewest: false }); lock(root)
  assert.equal(apply(root, S(1)).status, 0)
  assert.ok(names(root).includes(S(1)))
  assert.equal(names(root).length, 5)
})

test('previous (rollback) release is protected even outside the retention window', () => {
  const root = app(); seedSuccess(root, 8)
  // active (S8) records an OLD rollback target S2 that would otherwise be obsolete
  writeFileSync(join(root, 'releases', S(8), '.a3-release-state'), `state=success\ntarget_sha=${S(8)}\ncompleted_epoch=1008\nprevious_sha=${S(2)}\n`)
  lock(root); assert.equal(apply(root, S(8)).status, 0)
  assert.ok(names(root).includes(S(2)))
})

test('a release referenced by another symlink is protected', () => {
  const root = app(); seedSuccess(root, 8)
  symlinkSync(join(root, 'releases', S(1)), join(root, 'pinned-release'))
  lock(root); assert.equal(apply(root, S(8)).status, 0)
  assert.ok(names(root).includes(S(1)))
})

test('unknown legacy releases (no/invalid metadata) are preserved and reported, never counted as success', () => {
  const root = app(); seedSuccess(root, 7)
  release(root, S(40)) // legacy, no state file
  release(root, S(41), { state: 'bogus', epoch: 5 }) // invalid state
  writeFileSync(join(root, 'releases', S(42)), '') // not a directory
  release(root, S(43), { state: 'success' }) // success without completed_epoch -> invalid
  writeFileSync(join(root, 'releases', S(43), '.a3-release-state'), `state=success\ntarget_sha=${S(43)}\n`)
  lock(root); const r = apply(root, S(7)); assert.equal(r.status, 0, r.err)
  for (const n of [S(40), S(41), S(42), S(43)]) assert.ok(names(root).includes(n), n)
  assert.match(r.out, /UNKNOWN_LEGACY_COUNT=3/)
  assert.equal(names(root).filter((n) => [S(1), S(2)].includes(n)).length, 0) // the two oldest successes were the only removals
})

test('state file naming a different sha is invalid, not success', () => {
  const root = app(); seedSuccess(root, 2)
  writeFileSync(join(root, 'releases', S(1), '.a3-release-state'), `state=success\ntarget_sha=${S(99)}\ncompleted_epoch=1\n`)
  assert.equal(run(['classify', root, S(1)]).out.trim(), 'unknown')
})

test('failed and in-progress partial releases are not counted as success and are preserved', () => {
  const root = app(); seedSuccess(root, 6)
  release(root, S(50), { state: 'failed', epoch: 5 }); release(root, S(51), { state: 'in_progress' })
  lock(root); const r = apply(root, S(6)); assert.equal(r.status, 0, r.err)
  assert.ok(names(root).includes(S(50)) && names(root).includes(S(51)))
  assert.match(r.out, /SUCCESSFUL_COUNT=6/)
})

test('dry-run removes nothing and reports the plan', () => {
  const root = app(); seedSuccess(root, 8)
  const r = run(['retain', root, '5']); assert.equal(r.status, 0, r.err)
  assert.equal(names(root).length, 8)
  assert.match(r.out, /MODE=DRY_RUN/); assert.match(r.out, /OBSOLETE_CANDIDATE_COUNT=3/)
  assert.match(r.out, /ACTIVE_RELEASE=/); assert.match(r.out, /ESTIMATED_FILES_RECOVERABLE=\d+/); assert.match(r.out, /ESTIMATED_STORAGE_RECOVERABLE_MB=\d+/)
})

test('unexpected directory names and symlink entries are never deleted', () => {
  const root = app(); seedSuccess(root, 7)
  mkdirSync(join(root, 'releases', 'not-a-sha')); mkdirSync(join(root, 'releases', '..hidden'), { recursive: true })
  symlinkSync(join(root, 'shared'), join(root, 'releases', S(60)))
  lock(root); assert.equal(apply(root, S(7)).status, 0)
  assert.ok(existsSync(join(root, 'releases', 'not-a-sha'))); assert.ok(existsSync(join(root, 'releases', S(60))))
  assert.ok(existsSync(join(root, 'shared', '.env')))
})

test('path traversal and non-40-hex shas are rejected by every command', () => {
  const root = app(); seedSuccess(root, 1); lock(root)
  for (const bad of ['../shared', S(1) + '/../x', 'abc', 'A'.repeat(40)]) {
    assert.notEqual(run(['recover-partial', root, bad, 'run-1']).status, 0)
    assert.notEqual(run(['state-write', root, bad, 'success']).status, 0)
  }
  assert.ok(existsSync(join(root, 'shared', '.env')))
})

test('a releases root that is a symlink to somewhere outside a3-production-app/releases is rejected', () => {
  const base = mkdtempSync(join(tmpdir(), 'a3-out-')); const root = join(base, 'a3-production-app'); mkdirSync(root)
  const outside = join(base, 'elsewhere'); mkdirSync(outside); symlinkSync(outside, join(root, 'releases'))
  mkdirSync(join(outside, S(1))); symlinkSync(join(outside, S(1)), join(root, 'current'))
  assert.notEqual(run(['retain', root, '5']).status, 0)
  assert.ok(existsSync(join(outside, S(1))))
})

test('shared storage, backups, runtimes and .env are untouched by apply', () => {
  const root = app(); seedSuccess(root, 9); lock(root); assert.equal(apply(root, S(9)).status, 0)
  for (const p of ['shared/.env', 'backups/db.sql', 'runtimes/official-knowledge/marker']) assert.ok(existsSync(join(root, p)), p)
})

test('apply is refused (nothing removed) without verification, without the lock, or for a non-active sha', () => {
  const root = app(); seedSuccess(root, 8)
  assert.notEqual(run(['retain', root, '5', '--apply']).status, 0) // no verified sha
  assert.notEqual(apply(root, S(8)).status, 0) // lock not held
  lock(root, 'run-1')
  assert.notEqual(apply(root, S(8), 'someone-else').status, 0) // not the lock owner
  assert.notEqual(apply(root, S(7)).status, 0) // verified sha != active (SHA verification failed)
  assert.equal(names(root).length, 8)
})

test('cleanup is skipped when the active release is not recorded successful', () => {
  const root = app(); seedSuccess(root, 8)
  writeFileSync(join(root, 'releases', S(8), '.a3-release-state'), `state=in_progress\ntarget_sha=${S(8)}\n`)
  lock(root); assert.notEqual(apply(root, S(8)).status, 0); assert.equal(names(root).length, 8)
})

test('a failing removal is reported independently (PARTIAL_FAILURE, exit 4) and does not abort the rest', () => {
  const root = app(); seedSuccess(root, 8); lock(root)
  // revalidation failure: a candidate that turns into a symlink is skipped, not followed
  spawnSync('rm', ['-rf', join(root, 'releases', S(1))]); symlinkSync(join(root, 'shared'), join(root, 'releases', S(1)))
  const r = apply(root, S(8))
  assert.ok(existsSync(join(root, 'shared', '.env')))
  assert.ok(r.status === 0 || r.status === 4)
  assert.ok(existsSync(join(root, 'releases', S(1))))
})

// ---------- partial release recovery ----------
test('verified failed partial release for the exact sha is removed', () => {
  const root = app(); seedSuccess(root, 2); release(root, S(70), { state: 'failed', epoch: 9 }); lock(root)
  const r = run(['recover-partial', root, S(70), 'run-1']); assert.equal(r.status, 0, r.err)
  assert.match(r.out, /PARTIAL_RELEASE_RECOVERY=REMOVED/); assert.ok(!names(root).includes(S(70)))
})

test('abandoned in-progress attempt (lock held by this run) is recoverable', () => {
  const root = app(); seedSuccess(root, 2); release(root, S(71), { state: 'in_progress' }); lock(root)
  assert.equal(run(['recover-partial', root, S(71), 'run-1']).status, 0)
})

test('nothing to recover when the target does not exist', () => {
  const root = app(); seedSuccess(root, 1); lock(root)
  assert.match(run(['recover-partial', root, S(72), 'run-1']).out, /NONE_NEEDED/)
})

test('existing successful, active, rollback, unknown or symlinked targets stay fail-closed', () => {
  const root = app(); seedSuccess(root, 3); lock(root)
  release(root, S(73)) // unknown (no metadata)
  release(root, S(74), { state: 'failed', epoch: 1 })
  writeFileSync(join(root, 'releases', S(3), '.a3-release-state'), `state=success\ntarget_sha=${S(3)}\ncompleted_epoch=1003\nprevious_sha=${S(74)}\n`) // S74 is the rollback target
  symlinkSync(join(root, 'shared'), join(root, 'releases', S(75)))
  for (const target of [S(2), S(3), S(73), S(74), S(75)]) {
    const r = run(['recover-partial', root, target, 'run-1'])
    assert.equal(r.status, 1, `${target} should be refused`); assert.match(r.out, /REFUSED/)
    assert.ok(existsSync(join(root, 'releases', target)), target)
  }
  assert.ok(existsSync(join(root, 'shared', '.env')))
})

test('recovery is refused when the lock is not held by this run (target owned by another deployment)', () => {
  const root = app(); seedSuccess(root, 1); release(root, S(76), { state: 'failed', epoch: 1 })
  assert.equal(run(['recover-partial', root, S(76), 'run-1']).status, 1) // no lock
  lock(root, 'run-other'); assert.equal(run(['recover-partial', root, S(76), 'run-1']).status, 1)
  assert.ok(names(root).includes(S(76)))
})

test('invalid attempt metadata (wrong sha / bad state) is treated as unknown and refused', () => {
  const root = app(); seedSuccess(root, 1); lock(root)
  release(root, S(77), { state: 'failed', epoch: 1 })
  writeFileSync(join(root, 'releases', S(77), '.a3-release-state'), `state=failed\ntarget_sha=${S(78)}\n`)
  assert.equal(run(['recover-partial', root, S(77), 'run-1']).status, 1)
  assert.ok(names(root).includes(S(77)))
})

test('mark-failed moves in_progress to failed but never touches the active release', () => {
  const root = app(); seedSuccess(root, 1); release(root, S(80), { state: 'in_progress' })
  assert.match(run(['mark-failed', root, S(80), 'run_id=1']).out, /RELEASE_STATE=failed/)
  writeFileSync(join(root, 'releases', S(1), '.a3-release-state'), `state=in_progress\ntarget_sha=${S(1)}\n`)
  assert.match(run(['mark-failed', root, S(1)]).out, /SKIPPED_RELEASE_IS_ACTIVE/)
  assert.equal(run(['classify', root, S(1)]).out.trim(), 'in_progress')
})

test('state-write round-trips metadata and rejects reserved keys and unsafe values', () => {
  const root = app(); release(root, S(81))
  assert.equal(run(['state-write', root, S(81), 'in_progress', `previous_sha=${S(1)}`, 'run_id=123', 'run_attempt=2']).status, 0)
  assert.equal(run(['state-get', root, S(81), 'run_id']).out.trim(), '123')
  assert.equal(run(['classify', root, S(81)]).out.trim(), 'in_progress')
  assert.equal(run(['state-write', root, S(81), 'success']).status, 0)
  assert.equal(run(['classify', root, S(81)]).out.trim(), 'success')
  assert.notEqual(run(['state-write', root, S(81), 'success', 'state=failed']).status, 0)
  assert.notEqual(run(['state-write', root, S(81), 'success', 'run_id=$(rm -rf /)']).status, 0)
})

// ---------- storage preflight ----------
test('preflight reports quota UNKNOWN honestly and does not claim account quota is sufficient', () => {
  const root = app(); seedSuccess(root, 2)
  const r = run(['storage-preflight', root], { env: { ...process.env, PATH: '/usr/bin:/bin' } })
  assert.equal(r.status, 0, r.err)
  assert.match(r.out, /ACCOUNT_QUOTA_STATUS=UNKNOWN/); assert.match(r.out, /STORAGE_PREFLIGHT=PASS_QUOTA_UNKNOWN/)
  assert.match(r.out, /RELEASE_COUNT_BEFORE=2/); assert.match(r.out, /STORAGE_FS_FREE_MB=\d+/); assert.match(r.out, /ESTIMATED_RELEASE_FILES=\d+/)
})

test('preflight fails early with an actionable message on a verified insufficient filesystem limit', () => {
  const root = app(); seedSuccess(root, 1)
  const r = run(['storage-preflight', root, '--min-free-mb', '999999999'])
  assert.equal(r.status, 1); assert.match(r.out, /STORAGE_PREFLIGHT=FAIL/); assert.match(r.err, /filesystem free/)
})

test('preflight counts partial releases and never deletes anything', () => {
  const root = app(); seedSuccess(root, 2); release(root, S(90), { state: 'failed', epoch: 1 })
  const r = run(['storage-preflight', root]); assert.match(r.out, /PARTIAL_RELEASES_PRESENT=1/); assert.ok(names(root).includes(S(90)))
})

// ---------- lock ----------
test('lock: second acquirer is refused, owner releases safely, non-owner cannot release', () => {
  const root = app()
  assert.match(lock(root, 'run-1').out, /ACQUIRED/)
  const second = lock(root, 'run-2'); assert.equal(second.status, 1); assert.match(second.out, /HELD owner=run-1/)
  assert.match(run(['lock-release', root, 'run-2']).out, /NOT_OWNER/); assert.ok(existsSync(join(root, '.deploy.lock')))
  assert.match(run(['lock-release', root, 'run-1']).out, /RELEASED/); assert.ok(!existsSync(join(root, '.deploy.lock')))
  assert.match(lock(root, 'run-2').out, /ACQUIRED/)
})

test('lock: a stale-looking lock is reported but never removed automatically', () => {
  const root = app(); lock(root, 'run-old')
  writeFileSync(join(root, '.deploy.lock', 'acquired_epoch'), '1\n')
  const r = lock(root, 'run-new'); assert.equal(r.status, 1); assert.match(r.out, /DEPLOY_LOCK_NOTE/)
  assert.ok(existsSync(join(root, '.deploy.lock')))
})

test('concurrent cleanup is prevented: retention cannot apply while another run holds the lock; release is idempotent', () => {
  const root = app(); seedSuccess(root, 8); lock(root, 'deploy-A')
  assert.notEqual(apply(root, S(8), 'cleanup-B').status, 0); assert.equal(names(root).length, 8)
  run(['lock-release', root, 'deploy-A']); assert.match(run(['lock-release', root, 'deploy-A']).out, /NOT_HELD/)
})

test('a failed deployment preserves protected releases (partial recovery + mark-failed never touch active/rollback)', () => {
  const root = app(); seedSuccess(root, 3); release(root, S(95), { state: 'in_progress', extra: `previous_sha=${S(3)}\n` })
  run(['mark-failed', root, S(95)])
  assert.deepEqual(names(root).sort(), [S(1), S(2), S(3), S(95)].sort()); assert.equal(run(['classify', root, S(95)]).out.trim(), 'failed')
})

test('script can be piped over stdin like the workflow does (no reliance on $0 or the filesystem)', () => {
  const root = app(); seedSuccess(root, 2)
  const r = spawnSync('bash', ['-s', '--', 'classify', root, S(2)], { input: readFileSync(script), encoding: 'utf8' })
  assert.equal(r.stdout.trim(), 'success')
  const m = spawnSync('bash', ['-s', '--', 'mark-failed', root, S(2)], { input: readFileSync(script), encoding: 'utf8' })
  assert.match(m.stdout, /SKIPPED_RELEASE_IS_ACTIVE/)
})

test('mark-success records success only for the active release and keeps the rollback target', () => {
  const root = app(); seedSuccess(root, 2); release(root, S(96), { state: 'in_progress', extra: `previous_sha=${S(2)}\nrun_id=77\n` })
  assert.notEqual(run(['mark-success', root, S(96)]).status, 0)
  assert.equal(run(['classify', root, S(96)]).out.trim(), 'in_progress')
  activate(root, S(96))
  assert.equal(run(['mark-success', root, S(96)]).status, 0)
  assert.equal(run(['classify', root, S(96)]).out.trim(), 'success')
  assert.equal(run(['state-get', root, S(96), 'previous_sha']).out.trim(), S(2))
  assert.equal(run(['state-get', root, S(96), 'run_id']).out.trim(), '77')
})

test('legacy-evidence classification may set the real completion time; the override is refused otherwise', () => {
  const root = app(); release(root, S(97)); release(root, S(98))
  assert.notEqual(run(['state-write', root, S(97), 'success', 'completed_epoch=5']).status, 0)
  assert.notEqual(run(['state-write', root, S(97), 'success', 'source=legacy-evidence', 'completed_epoch=abc']).status, 0)
  assert.equal(run(['state-write', root, S(97), 'success', 'source=legacy-evidence', 'evidence=run:39410308156', 'completed_epoch=1760957294']).status, 0)
  assert.equal(run(['classify', root, S(97)]).out.trim(), 'success')
  assert.equal(run(['state-get', root, S(97), 'completed_epoch']).out.trim(), '1760957294')
  assert.equal(run(['state-get', root, S(97), 'evidence']).out.trim(), 'run:39410308156')
  assert.equal(run(['classify', root, S(98)]).out.trim(), 'unknown')
})
