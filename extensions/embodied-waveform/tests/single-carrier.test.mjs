/** Exercise the packaged single-carrier tools with the host's real file and subprocess providers. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const runtime = process.env.WAVEFORM_TEST_RUNTIME
const engine = process.env.WAVEFORM_SC_ENGINE || 'numpy'
const reference = { structure_id: 'reference_link', modulation: 'qpsk', tx_chain: ['qpsk_mod'], rx_chain: ['qpsk_demod'] }
const trial = { bits: 4096, esN0Db: 14, seed: 1 }

test(`packaged single-carrier tools export, import and diagnose a local link with ${engine}`, {
  skip: !runtime, timeout: 180000,
}, async t => {
  const require = createRequire(join(resolve(runtime), 'package.json'))
  const load = specifier => import(pathToFileURL(require.resolve(specifier)).href)
  const [{ Context }, { default: Subprocess }, { default: FileSystem }, singleCarrier] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-subprocess-local'), load('@deepseek-ai/dsh-fs-local'),
    load('@local/embodied-waveform/single-carrier'),
  ])
  const cwd = await mkdtemp(resolve('.cache/single-carrier-'))
  const host = new Context()
  const subprocess = await host.plugin(Subprocess)
  const filesystem = await host.plugin(FileSystem, { cwd })
  t.after(async () => {
    await filesystem.dispose()
    await subprocess.dispose()
  })
  const tools = new Map()
  let mode = 'workspace-write'
  const ctx = {
    effect: register => register(),
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    sandboxPolicy: { resolve: () => ({ mode, workspaceRoot: cwd }) },
    subprocess: host.subprocess,
    fs: host.fs,
  }
  const wslDistribution = process.env.WAVEFORM_OFDM_WSL_DISTRO || ''
  const pythonCommand = process.env.WAVEFORM_OFDM_PYTHON || (process.platform === 'win32' && !wslDistribution ? 'python' : 'python3')
  singleCarrier.apply(ctx, { pythonCommand, wslDistribution, engine, commandTimeoutMs: 90000 })
  const exec = { agent: { session: { header: { cwd } } }, callId: 'single-carrier-fixture', signal: AbortSignal.timeout(150000) }
  const call = (name, args = {}) => tools.get('single_carrier_' + name).execute(args, exec)

  const catalog = await call('catalog')
  assert.equal(catalog.modules.length, 20)
  assert.equal(catalog.modulations.length, 7)
  assert.ok(catalog.companionBlockIds.includes('digital_symbol_sync_xx'))
  const sync = (await call('catalog', { name: 'symbol_sync' })).modules[0]
  assert.deepEqual(sync.params['sync.timing'].options, ['gardner'])
  await assert.rejects(call('catalog', { name: 'unknown' }), { code: 'SINGLE_CARRIER_UNKNOWN_MODULE' })

  mode = 'read-only'
  await assert.rejects(call('export_grc', { spec: reference }), { code: 'FS_SANDBOX_DENIED' })
  assert.deepEqual(await readdir(cwd), [])
  mode = 'workspace-write'

  const demo = engine === 'gnuradio' ? { structure_id: 'shaped_link', modulation: 'qpsk' } : reference
  const exported = await call('export_grc', { spec: demo })
  const original = await readFile(join(cwd, exported.path), 'utf8')
  assert.match(original, /repeat: 'False'/)
  const imported = await call('import_grc', { path: exported.path })
  assert.deepEqual(imported.spec, exported.spec)
  assert.equal(imported.sourceSha256, createHash('sha256').update(original).digest('hex'))

  const unsupportedPath = 'unsupported.grc'
  await writeFile(join(cwd, unsupportedPath), original.replace('blocks_vector_sink_x', 'epy_block'))
  await assert.rejects(call('import_grc', { path: unsupportedPath }), { code: 'SINGLE_CARRIER_UNSUPPORTED_GRC' })
  await writeFile(join(cwd, unsupportedPath), original.replace('analog.GR_GAUSSIAN', 'custom_noise()'))
  await assert.rejects(call('import_grc', { path: unsupportedPath }), { code: 'SINGLE_CARRIER_UNSUPPORTED_GRC' })
  await assert.rejects(call('simulate', { spec: reference, ...trial, grcPath: exported.path }), { code: 'INVALID_ARGS' })

  if (engine === 'gnuradio') {
    const editedPath = 'edited.grc'
    await writeFile(join(cwd, editedPath), original.replaceAll(', 0.35,', ', 0.5,').replace('0.062832', '0.071'))
    const edit = await call('import_grc', { path: editedPath })
    assert.equal(edit.spec.pulse_shape.rolloff, 0.5)
    assert.equal(edit.spec.sync.loop_bw, 0.071)
    await assert.rejects(call('simulate', { ...trial, spec: { ...demo, tx_chain: exported.spec.tx_chain,
      rx_chain: ['rrc_matched_filter', 'qpsk_demod'] } }), { code: 'SINGLE_CARRIER_ALIGNMENT_FAILED' })
  }

  const summary = await call('simulate', { grcPath: exported.path, ...trial })
  const [constellation, spectrum, report] = await Promise.all(summary.files.map(path => readFile(join(cwd, path), 'utf8')))
  assert.match(constellation, /<circle /)
  assert.match(spectrum, /<polyline /)
  const diagnostics = JSON.parse(report)
  assert.equal(diagnostics.sourceSha256, imported.sourceSha256)
  assert.equal(diagnostics.engine, engine)
  assert.equal(diagnostics.spectrum.units, 'cycles/symbol')
  assert.equal(diagnostics.spectrum.curve.length, diagnostics.spectrum.bins)
  assert.ok(diagnostics.constellation.length > 0 && diagnostics.constellation.length <= 768)
  assert.ok(diagnostics.metrics.n_bits >= 4000 && diagnostics.metrics.n_bits <= trial.bits)
  assert.equal(diagnostics.metrics.ber, diagnostics.metrics.n_errors / diagnostics.metrics.n_bits)
  assert.ok(Number.isFinite(diagnostics.metrics.evm_pct))
  if (engine === 'numpy') {
    assert.equal(diagnostics.metrics.ber, 0)
    const noisier = await call('simulate', { ...trial, esN0Db: 0 })
    assert.ok(noisier.metrics.ber > 0.1)
    assert.ok(noisier.metrics.evm_pct > diagnostics.metrics.evm_pct)
  }
  t.diagnostic(JSON.stringify({ engine, metrics: diagnostics.metrics, graph: join(cwd, exported.path),
    artifacts: summary.files.map(path => join(cwd, path)) }))
})
