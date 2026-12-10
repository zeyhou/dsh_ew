/** Validate the shipped SigMF exporter through the product's existing analysis tools. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const runtime = process.env.WAVEFORM_TEST_RUNTIME
const signalConfig = { modulation: 'qpsk', code_rate: '1/2', tx_power_db: -6, pilot_pattern: 'symbol_2_11', cp_samples: 16 }
const options = { informationBits: 360, seed: 101 }
const digest = (bytes, name = 'sha256') => createHash(name).update(bytes).digest('hex')

test('the packaged OFDM exporter produces readable SigMF with the expected sample count and power', {
  skip: !runtime, timeout: 180000,
}, async () => {
  const require = createRequire(join(resolve(runtime), 'package.json'))
  const load = specifier => import(pathToFileURL(require.resolve(specifier)).href)
  const [{ Context }, { default: Subprocess }, { default: FileSystem }, ofdm, waveform] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-subprocess-local'), load('@deepseek-ai/dsh-fs-local'),
    load('@local/embodied-waveform/ofdm'), load('@local/embodied-waveform'),
  ])
  const scratch = await mkdtemp(resolve('.cache/ofdm-iq-'))
  const cwd = join(scratch, 'workspace')
  await mkdir(cwd)
  const host = new Context()
  const subprocess = await host.plugin(Subprocess)
  const filesystem = await host.plugin(FileSystem, { cwd })
  const tools = new Map()
  const jobs = new Map()
  let mode = 'workspace-write'
  const ctx = {
    effect: register => register(),
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    jobs: { start(spec) {
      const id = 'ofdm-fixture-' + (jobs.size + 1)
      jobs.set(id, spec.run({ updateProgress() {} }))
      return id
    } },
    sandboxPolicy: { resolve: () => ({ mode, workspaceRoot: cwd }) },
    subprocess: host.subprocess,
    fs: host.fs,
  }
  const backend = process.env.WAVEFORM_OFDM_ENGINE || 'numpy'
  const exec = { agent: { id: 'iq-fixture', session: { header: { cwd } } }, callId: 'fixture', signal: new AbortController().signal }
  const call = (name, args) => tools.get(name).execute(args, exec)

  async function analyze(exported) {
    const args = { path: exported.metaPath, unit: 'normalized' }
    const inspected = await call('waveform_inspect', args)
    const analyzed = await call('waveform_analyze', args)
    const raw = await readFile(join(cwd, exported.dataPath))
    const metadata = JSON.parse(await readFile(join(cwd, exported.metaPath), 'utf8'))
    assert.equal(exported.samples, 1120)
    assert.equal(raw.length, exported.samples * 8)
    assert.equal(inspected.samples, exported.samples)
    assert.equal(inspected.sampleRateHz, 1000000)
    assert.equal(inspected.source.datatype, 'cf32_le')
    assert.equal(inspected.source.complex, true)
    assert.equal(inspected.source.data.sha256, exported.dataSha256)
    assert.equal(digest(raw), exported.dataSha256)
    assert.equal(metadata.global['core:sha512'], digest(raw, 'sha512'))
    assert.ok(Math.abs(analyzed.stats.rms - 10 ** (-6 / 20)) < 1e-6)
    assert.ok(analyzed.occupiedBandwidthHz > 0 && analyzed.occupiedBandwidthHz <= analyzed.sampleRateHz)
    return analyzed
  }

  try {
    ofdm.apply(ctx, { stateDir: join(scratch, 'private'), pythonCommand: process.env.WAVEFORM_OFDM_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
      wslDistribution: process.env.WAVEFORM_OFDM_WSL_DISTRO || '', engine: backend, commandTimeoutMs: 90000, pauseTimeoutMs: 30000 })
    waveform.apply(ctx, { maxBytes: 67108864, maxSpectrumSamples: 4096, maxBatchFiles: 32, analysisTimeoutMs: 300000 })
    mode = 'read-only'
    await assert.rejects(call('ofdm_export_iq', { config: signalConfig, ...options }), { code: 'FS_SANDBOX_DENIED' })
    assert.deepEqual(await readdir(cwd), [])
    mode = 'workspace-write'
    await assert.rejects(call('ofdm_export_iq', { config: signalConfig, experimentId: 'duplicate' }), { code: 'INVALID_ARGS' })
    const direct = await call('ofdm_export_iq', { config: signalConfig, ...options })
    const analyzed = await analyze(direct)
    const repeated = await call('ofdm_export_iq', { config: signalConfig, ...options })
    assert.equal(repeated.dataSha256, direct.dataSha256)
    const different = await call('ofdm_export_iq', { config: signalConfig, ...options, seed: options.seed + 1 })
    assert.notEqual(different.dataSha256, direct.dataSha256)
    const report = await call('waveform_report', { path: direct.metaPath, unit: 'normalized' })
    assert.equal(report.source.data.sha256, direct.dataSha256)
    for (const path of report.files) assert.ok((await readFile(join(cwd, path))).length > 0)

    const { experimentId, jobId } = await call('ofdm_start', {
      goal: 'Minimize transmit power with BER < 5%.', objective: { kind: 'min_power', ber_limit: 0.05 },
      space: Object.fromEntries(Object.entries(signalConfig).map(([key, value]) => [key, [value]])),
      screenBits: 120, confirmationBits: 360,
    })
    const job = await jobs.get(jobId).done
    assert.equal(job.status, 'completed', job.detail)
    const confirmed = await call('ofdm_export_iq', { experimentId, ...options })
    await analyze(confirmed)
    assert.equal(confirmed.dataSha256, direct.dataSha256)
    await writeFile(join(scratch, 'acceptance.json'), JSON.stringify({
      backend, direct, confirmed, analysis: { rms: analyzed.stats.rms, occupiedBandwidthHz: analyzed.occupiedBandwidthHz },
      report: report.files,
    }, null, 2) + '\n')
    console.log(join(scratch, 'acceptance.json'))
  } finally {
    for (const job of jobs.values()) job.cancel()
    await Promise.allSettled([...jobs.values()].map(job => job.done))
    await filesystem.dispose()
    await subprocess.dispose()
  }
})
