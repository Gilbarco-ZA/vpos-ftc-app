import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../../scripts/doms-release-evidence.cjs', import.meta.url), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

// Execute the real evidence orchestration without building the application,
// contacting a controller, or producing a release evidence artifact.
function simulate(failScript) {
  const calls = []
  let report
  const process = {
    argv: ['node', 'doms-release-evidence.cjs'],
    cwd: () => '/fixture',
    platform: 'linux',
    stdout: { write() {} },
  }
  const modules = {
    child_process: {
      spawnSync(command, args) {
        assert.equal(command, 'npm')
        assert.equal(args[0], 'run')
        const script = args[1]
        assert.ok(Object.hasOwn(manifest.scripts, script), `Unknown npm script: ${script}`)
        calls.push(script)
        return { status: script === failScript ? 1 : 0, stdout: '', stderr: '' }
      },
    },
    fs: {
      mkdirSync() {},
      writeFileSync(_file, body) { report = JSON.parse(body) },
    },
    path: { resolve: (file) => file, dirname: () => '.' },
  }
  runInNewContext(source, {
    require: (name) => {
      assert.ok(Object.hasOwn(modules, name), `Unexpected dependency: ${name}`)
      return modules[name]
    },
    process,
    console: { log() {} },
  })
  return { calls, report, exitCode: process.exitCode }
}

test('release evidence uses defined npm scripts and checks documentation', () => {
  const { calls, report, exitCode } = simulate()
  for (const required of ['build', 'test', 'test:jpl-protocol', 'doms:jpl-sim:selftest', 'doms:jpl-sim:validate', 'check:docs']) {
    assert.ok(calls.includes(required), `Missing release check: ${required}`)
  }
  assert.equal(new Set(calls).size, calls.length)
  assert.equal(report.overallStatus, 'passed')
  assert.equal(report.summary.passed, calls.length)
  assert.equal(exitCode, 0)
})

test('release evidence fails closed and stops after a failed check', () => {
  const { calls, report, exitCode } = simulate('test:jpl-protocol')
  assert.equal(calls.at(-1), 'test:jpl-protocol')
  assert.equal(report.overallStatus, 'failed')
  assert.equal(report.summary.failed, 1)
  assert.ok(report.summary.executed < report.summary.requested)
  assert.equal(exitCode, 1)
})
