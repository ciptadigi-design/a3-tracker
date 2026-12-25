import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const verify = new URL('./verify-official-python-runtime.sh', import.meta.url).pathname
const provision = new URL('./provision-official-python-runtime.sh', import.meta.url).pathname
const IDENTITY = 'python311-pypdf-6.14.2-crypto-50.0.1-v1'

// Fake interpreter: answers the identity probe with a configurable version triple and defers
// the JSON field extraction to the real python3 so verify-official-python-runtime.sh runs unmodified.
const interpreter = ({ python = [3, 11, 14], pypdf = '6.14.2', crypto = '50.0.1' } = {}) => `#!/usr/bin/env bash
case "$*" in
  *"import cryptography"*) echo '{"python": [${python}], "pypdf": "${pypdf}", "cryptography": "${crypto}"}'; exit 0 ;;
  *"json.load"*) exec python3 "$@" ;;
  *"-m pip"*) exit 0 ;;
  *"sys.version_info.major"*) echo "${python[0]}.${python[1]}"; exit 0 ;;
esac
exit 0
`

const dir = () => mkdtempSync(join(tmpdir(), 'a3-pyrt-'))
const exe = (path, body) => { writeFileSync(path, body); chmodSync(path, 0o755); return path }
const run = (script, args) => spawnSync('bash', [script, ...args], { encoding: 'utf8' })

test('verify accepts a valid regular executable', () => {
  const r = run(verify, [exe(join(dir(), 'python'), interpreter())])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /OFFICIAL_PYTHON_RUNTIME=PASS/)
})

test('verify accepts a symlink that resolves to a regular executable', () => {
  const d = dir(); const real = exe(join(d, 'real'), interpreter()); symlinkSync(real, join(d, 'link'))
  assert.equal(run(verify, [join(d, 'link')]).status, 0)
})

test('verify rejects missing, broken-symlink, directory and non-executable targets (fail closed)', () => {
  const d = dir(); mkdirSync(join(d, 'adir')); symlinkSync(join(d, 'nowhere'), join(d, 'broken'))
  writeFileSync(join(d, 'plain'), interpreter())
  for (const target of [join(d, 'missing'), join(d, 'broken'), join(d, 'adir')]) {
    const r = run(verify, [target]); assert.equal(r.status, 1); assert.match(r.stderr, /not a regular file/)
  }
  const r = run(verify, [join(d, 'plain')]); assert.equal(r.status, 1); assert.match(r.stderr, /not executable/)
})

test('verify rejects relative paths and unsupported Python or library versions', () => {
  assert.match(run(verify, ['python']).stderr, /must be absolute/)
  const cases = [[{ python: [3, 12, 1] }, /Python 3\.11/], [{ pypdf: '6.0.0' }, /pypdf 6\.14\.2/], [{ crypto: '1.0.0' }, /cryptography 50\.0\.1/]]
  for (const [opts, message] of cases) {
    const r = run(verify, [exe(join(dir(), 'python'), interpreter(opts))]); assert.equal(r.status, 1); assert.match(r.stderr, message)
  }
})

function fixture({ basePython = interpreter() } = {}) {
  const root = dir()
  const requirements = join(root, 'requirements.txt')
  writeFileSync(requirements, 'pypdf==6.14.2 \\\n    --hash=sha256:3f07891af76dc002657e04993ab9b4de81de29f9013b9761d0b7968bff12e946\ncryptography==50.0.1 \\\n    --hash=sha256:00\n')
  // Fake base: `-m venv [--copies] DIR` creates DIR/bin/python; records whether --copies was passed.
  const base = exe(join(root, 'base-python'), `#!/usr/bin/env bash
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  shift 2; copies=no; [ "$1" = "--copies" ] && { copies=yes; shift; }
  mkdir -p "$1/bin"; echo "$copies" > "${root}/copies-flag"
  cat > "$1/bin/python" <<'PY'
${interpreter()}PY
  chmod +x "$1/bin/python"; exit 0
fi
${basePython.split('\n').slice(1).join('\n')}`)
  return { root, requirements, base, runtimeRoot: join(root, 'runtimes', IDENTITY) }
}

test('provisioning builds a --copies venv whose interpreter is a regular file', () => {
  const f = fixture(); mkdirSync(join(f.root, 'runtimes'))
  const r = run(provision, [f.base, f.runtimeRoot, f.requirements])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /OFFICIAL_PYTHON_RUNTIME_PROVISIONED=/)
  assert.equal(lstatSync(join(f.runtimeRoot, 'bin', 'python')).isFile(), true)
  assert.equal(readFileSync(join(f.root, 'copies-flag'), 'utf8').trim(), 'yes')
})

test('an existing runtime that passes verification is left untouched', () => {
  const f = fixture(); mkdirSync(join(f.runtimeRoot, 'bin'), { recursive: true })
  exe(join(f.runtimeRoot, 'bin', 'python'), interpreter())
  const r = run(provision, [f.base, f.runtimeRoot, f.requirements])
  assert.equal(r.status, 0); assert.match(r.stdout, /ALREADY_PROVISIONED/); assert.equal(existsSync(join(f.root, 'copies-flag')), false)
})

test('an existing runtime with a broken symlink interpreter is moved aside, never deleted, and replaced', () => {
  const f = fixture(); mkdirSync(join(f.runtimeRoot, 'bin'), { recursive: true })
  symlinkSync('/nonexistent/python', join(f.runtimeRoot, 'bin', 'python'))
  const r = run(provision, [f.base, f.runtimeRoot, f.requirements])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(lstatSync(join(f.runtimeRoot, 'bin', 'python')).isFile(), true)
  const aside = readdirSync(join(f.runtimeRoot, '..')).filter((n) => n.includes('.superseded-'))
  assert.equal(aside.length, 1)
  assert.equal(lstatSync(join(f.runtimeRoot, '..', aside[0], 'bin', 'python')).isSymbolicLink(), true)
})

test('if the replacement cannot be verified the original runtime is restored and the gate fails', () => {
  const f = fixture(); mkdirSync(join(f.runtimeRoot, 'bin'), { recursive: true })
  symlinkSync('/nonexistent/python', join(f.runtimeRoot, 'bin', 'python'))
  const base = exe(join(f.root, 'bad-base'), `#!/usr/bin/env bash
if [ "$1" = "-m" ]; then shift 2; [ "$1" = "--copies" ] && shift; mkdir -p "$1/bin"; cat > "$1/bin/python" <<'PY'
${interpreter({ python: [3, 12, 0] })}PY
chmod +x "$1/bin/python"; exit 0; fi
echo 3.11
`)
  const r = run(provision, [base, f.runtimeRoot, f.requirements])
  assert.notEqual(r.status, 0)
  assert.equal(lstatSync(join(f.runtimeRoot, 'bin', 'python')).isSymbolicLink(), true)
  assert.equal(readdirSync(join(f.runtimeRoot, '..')).some((n) => n.includes('.superseded-') || n.includes('.tmp.')), false)
})

test('provisioning still rejects a base interpreter that is not Python 3.11 and a wrong runtime identity', () => {
  const f = fixture({ basePython: interpreter({ python: [3, 12, 0] }) })
  assert.notEqual(run(provision, [f.base, f.runtimeRoot, f.requirements]).status, 0)
  assert.notEqual(run(provision, [fixture().base, join(f.root, 'runtimes', 'other-identity'), f.requirements]).status, 0)
})
