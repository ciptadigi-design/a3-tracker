import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const wf = readFileSync(new URL('../../.github/workflows/deploy-production.yml', import.meta.url), 'utf8')
const at = (needle) => { const i = wf.indexOf(needle); assert.ok(i >= 0, `missing: ${needle}`); return i }

test('storage preflight and the host lock come before any release creation or upload', () => {
  assert.ok(at('- name: Storage preflight') < at('- name: Acquire host deployment lock'))
  assert.ok(at('- name: Acquire host deployment lock') < at('- name: Create destination directory'))
  assert.ok(at('- name: Acquire host deployment lock') < at('- name: Upload exact-SHA payload'))
})

test('partial recovery precedes creation and the create step still fails closed on an existing directory', () => {
  assert.ok(at('- name: Recover verified failed partial release') < at('- name: Create fresh release directory'))
  assert.match(wf, /test ! -e "\$RELEASE" \|\| \{ echo "release directory already exists/)
})

test('security gates keep their order; success is recorded only after health/SHA smoke, retention only after success', () => {
  assert.ok(at('provisioning gate (7a)') < at('runtime preflight gate (8a)'))
  assert.ok(at('- name: Health and version smoke tests') < at('- name: Record release success'))
  assert.ok(at('- name: Record release success') < at('- name: Release retention'))
  assert.ok(at('- name: Atomic current symlink activation') < at('- name: Record release success'))
})

test('retention is applied with the verified sha and lock owner, never fails the deploy, and warns visibly', () => {
  assert.match(wf, /retain "\$\{\{ env\.APP_ROOT \}\}" 5 --apply --verified-sha "\$\{\{ inputs\.commit_sha \}\}" --lock-owner "\$LOCK_OWNER"/)
  assert.match(wf, /::warning::Release retention/)
  const step = wf.slice(at('- name: Release retention'), at('- name: Mark an unfinished attempt'))
  assert.match(step, /exit 0\s*$/)
})

test('lock is always released by its owner and a failure marks only unfinished attempts', () => {
  assert.match(wf, /if: always\(\) && steps\.lock\.outcome == 'success'/)
  assert.match(wf, /lock-release/)
  assert.match(wf, /if: failure\(\)\n\s+continue-on-error: true/)
  assert.match(wf, /mark-failed/)
})

test('workflow keeps the non-cancelling production-deploy concurrency group and python --copies provisioning stays', () => {
  assert.match(wf, /concurrency:\n  group: production-deploy\n  cancel-in-progress: false/)
  assert.match(readFileSync(new URL('./provision-official-python-runtime.sh', import.meta.url), 'utf8'), /-m venv --copies/)
})

test('summary exposes the required fields without printing secrets', () => {
  for (const key of ['TARGET_SHA', 'PREVIOUS_SHA', 'ACTIVE_SHA', 'DEPLOYMENT_STATUS', 'HEALTH_STATUS', 'PYTHON_RUNTIME_STATUS', 'STORAGE_PREFLIGHT', 'ACCOUNT_QUOTA_STATUS', 'RELEASE_COUNT_BEFORE', 'RETENTION_STATUS', 'RELEASES_REMOVED', 'RELEASE_COUNT_AFTER']) assert.ok(wf.includes(key), key)
  const summary = wf.slice(at('- name: Deployment summary'), at('- name: Report'))
  assert.doesNotMatch(summary, /secrets\./)
})
