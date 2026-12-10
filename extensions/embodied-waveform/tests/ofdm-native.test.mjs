/** Exercise the packaged OFDM tool adapter with the real subprocess provider. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const runtime = process.env.WAVEFORM_TEST_RUNTIME
const referencePath = process.env.WAVEFORM_TEST_REFERENCE
const fixture = JSON.parse(await readFile(new URL('ofdm-fixtures.json', import.meta.url)))
const sourceRoot = new URL('../ofdm/runtime/', import.meta.url)

const sha = value => createHash('sha256').update(value).digest('hex')
const execute = promisify(execFile)

async function assertPortClosed() {
  if (process.env.WAVEFORM_TEST_WORKER_NETWORK_NAMESPACE === '1') {
    const distro = process.env.WAVEFORM_OFDM_WSL_DISTRO
    const python = process.env.WAVEFORM_OFDM_PYTHON
    const enter = ['--distribution', distro, '--exec']
    const current = await execute('wsl.exe', [...enter, 'readlink', '/proc/self/ns/net'])
    const isolated = await execute('wsl.exe', [...enter, python, '-I', '-B', '-c',
      "import os,socket; print(os.readlink('/proc/self/ns/net')); s=socket.socket(); s.settimeout(2); assert s.connect_ex(('127.0.0.1',8083)) != 0"])
    assert.match(isolated.stdout.trim(), /^net:\[\d+\]$/u)
    assert.notEqual(current.stdout.trim(), isolated.stdout.trim())
    return
  }
  await new Promise((done, reject) => {
    const connection = createConnection({ host: '127.0.0.1', port: 8083 })
    connection.on('connect', () => { connection.destroy(); reject(new Error('Port 8083 is listening')) })
    connection.on('error', error => error.code === 'ECONNREFUSED' ? done() : reject(error))
    connection.setTimeout(2000, () => connection.destroy(new Error('Port 8083 probe timed out')))
  })
}

test('OFDM source snapshot matches all pinned source hashes', async () => {
  const lock = JSON.parse(await readFile(new URL('SOURCE.lock.json', sourceRoot)))
  for (const [path, expected] of Object.entries(lock.sourceFiles)) {
    assert.equal(sha(await readFile(new URL(path, sourceRoot))), expected, path)
  }
})

test('packaged native tools match the original OFDM workflows with port 8083 closed', { skip: !(runtime && referencePath), timeout: 180000 }, async () => {
  await assertPortClosed()
  const directory = await mkdtemp(resolve('.cache/ofdm-native-'))
  const cwd = join(directory, 'workspace')
  await mkdir(cwd)
  const require = createRequire(join(resolve(runtime), 'package.json'))
  const load = specifier => import(pathToFileURL(require.resolve(specifier)).href)
  const { Context } = await load('@deepseek-ai/cordis')
  const { default: Subprocess } = await load('@deepseek-ai/dsh-subprocess-local')
  const { FsError } = await load('@deepseek-ai/dsh-fs')
  const { apply } = await load('@local/embodied-waveform/ofdm')
  const host = new Context()
  const scope = await host.plugin(Subprocess)
  const tools = new Map()
  const jobs = new Map()
  let pauseNext = false
  const ctx = {
    effect: action => action(),
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    subprocess: host.subprocess,
    jobs: { start(spec) {
      const id = 'ofdm-' + (jobs.size + 1)
      const hooks = spec.run({ updateProgress(line) {
        if (pauseNext && /^screening/u.test(line)) { pauseNext = false; hooks.cancel() }
      } })
      jobs.set(id, hooks)
      return id
    } },
    sandboxPolicy: { resolve: () => ({}) },
    fs: {
      resolve: async (path, options) => resolve(options.cwd, path),
      contains: (parent, child) => child.startsWith(parent + (process.platform === 'win32' ? '\\' : '/')),
      readText: path => readFile(path, 'utf8'),
      async writeText(path, contents) {
        await mkdir(resolve(path, '..'), { recursive: true })
        try { await writeFile(path, contents, { flag: 'wx' }) }
        catch (error) {
          if (error.code !== 'EEXIST') throw error
          throw new FsError('Fixture report exists', 'FS_ALREADY_EXISTS')
        }
      },
    },
  }
  const config = {
    stateDir: join(directory, 'state'), pythonCommand: process.env.WAVEFORM_OFDM_PYTHON || 'python3',
    wslDistribution: process.env.WAVEFORM_OFDM_WSL_DISTRO || '', engine: process.env.WAVEFORM_OFDM_ENGINE || 'numpy',
    commandTimeoutMs: 60000, pauseTimeoutMs: 30000,
  }
  const exec = { agent: { id: 'fixture', session: { header: { cwd } } }, callId: 'fixture', signal: new AbortController().signal }
  const invoke = (name, args, context = exec) => tools.get(name).execute(args, context)
  try {
    apply(ctx, config)
    assert.deepEqual([...tools.keys()], ['ofdm_capabilities', 'ofdm_start', 'ofdm_status', 'ofdm_resume', 'ofdm_report', 'ofdm_export_iq'])
    const capability = await invoke('ofdm_capabilities', {})
    assert.equal(capability.engine, config.engine)
    assert.equal(Object.values(capability.axes).reduce((total, axis) => total * axis.length, 1), 900)
    const reference = JSON.parse(await readFile(referencePath, 'utf8'))
    const summary = {}
    for (const example of fixture.experiments) {
      const kind = example.objective.kind
      pauseNext = kind === 'min_power'
      const { jobId, experimentId } = await invoke('ofdm_start', {
        ...example, space: fixture.space, screenBits: fixture.screenBits, confirmationBits: fixture.confirmationBits, repeats: fixture.repeats,
      })
      let outcome = await jobs.get(jobId).done
      if (kind === 'min_power') {
        assert.equal(outcome.status, 'killed', outcome.detail)
        assert.equal((await invoke('ofdm_status', { experimentId })).phase, 'paused')
        const resumed = await invoke('ofdm_resume', { experimentId })
        outcome = await jobs.get(resumed.jobId).done
      }
      assert.equal(outcome.status, 'completed', outcome.detail)
      const fields = { experimentId }
      const report = await invoke('ofdm_report', fields)
      assert.deepEqual(await invoke('ofdm_report', fields), report)
      const [markdown, json] = await Promise.all(report.files.map(file => readFile(join(cwd, file), 'utf8')))
      assert.equal(sha(markdown), report.contentSha256)
      const { facts } = JSON.parse(json)
      const expected = reference[kind]
      for (const key of ['selected_config', 'selection_status', 'totals']) assert.deepEqual(facts[key], expected[key], kind + ' ' + key)
      const workspaceKeys = await readdir(config.stateDir)
      const db = new DatabaseSync(join(config.stateDir, workspaceKeys[0], experimentId, 'runs', 'experiment', 'session.db'), { readOnly: true })
      try {
        const rows = db.prepare('SELECT params_json, metrics_json FROM iteration ORDER BY seq').all()
        const ledger = rows.map(row => ({ params: JSON.parse(row.params_json), metrics: JSON.parse(row.metrics_json) }))
          .filter(row => row.metrics.n_bits)
          .map(row => ({ phase: row.params.phase, seed: row.params.seed, config: row.params.config_hash, metrics: row.metrics }))
        assert.equal(ledger.length, expected.ledger.length)
        const order = row => row.phase + ':' + row.seed + ':' + row.config
        assert.deepEqual(ledger.toSorted((a, b) => order(a).localeCompare(order(b))),
          expected.ledger.toSorted((a, b) => order(a).localeCompare(order(b))))
      } finally { db.close() }
      const other = join(directory, 'other-workspace')
      await mkdir(other, { recursive: true })
      await assert.rejects(invoke('ofdm_status', fields, { ...exec, agent: { ...exec.agent, session: { header: { cwd: other } } } }),
        { code: 'OFDM_EXPERIMENT_NOT_FOUND' })
      summary[kind] = { selected: facts.selected_config, totals: facts.totals, report: report.files[0] }
    }
    await assertPortClosed()
    await writeFile(join(directory, 'acceptance.json'), JSON.stringify({ engine: capability, port8083: 'closed', summary }, null, 2))
    console.log(join(directory, 'acceptance.json'))
  } finally {
    for (const job of jobs.values()) job.cancel()
    await Promise.allSettled([...jobs.values()].map(job => job.done))
    await scope.dispose()
  }
})
