/** Keyless waveform format, numerical and artifact checks. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { test } from 'node:test'
import { compareWaveforms, createAnalysis, createPlotData } from '../analysis.js'
import { readWaveformJson, scanWaveform } from '../input.js'
import { renderPlot, renderReport } from '../report.js'
import { visualizeRecording, visualizeSnapshot } from '../visualization.js'

function fixture(entries) {
  const reads = []
  const files = new Map(Object.entries(entries).map(([path, value]) => [posix.resolve('/work', path), Buffer.from(value)]))
  const fs = {
    async resolve(path, { cwd }) { return posix.resolve(cwd, path) },
    contains(root, path) { return path === root || path.startsWith(root + '/') },
    async stat(path) {
      const bytes = files.get(path)
      return bytes ? { type: 'file', size: bytes.length, version: bytes } : undefined
    },
    async readByteRange(path, { offset, length }) {
      assert.ok(length <= 256 * 1024)
      reads.push({ path, offset, length })
      return files.get(path).subarray(offset, offset + length)
    },
    async readBytes(path, _signal, limit) {
      const bytes = files.get(path)
      assert.ok(bytes.length <= limit)
      return bytes
    },
  }
  return { fs, root: '/work', cwd: '/work', reads, files }
}

function csv(length, sample) {
  return 'time_s,value\n' + Array.from({ length }, (_, index) => index / 1024 + ',' + sample(index)).join('\n')
}

function iq(length, tone, little = true) {
  const buffer = Buffer.alloc(length * 8)
  for (let index = 0; index < length; index++) {
    const write = little ? 'writeFloatLE' : 'writeFloatBE'
    buffer[write](Math.cos(2 * Math.PI * tone * index / 1024), index * 8)
    buffer[write](Math.sin(2 * Math.PI * tone * index / 1024), index * 8 + 4)
  }
  return buffer
}

const maxBytes = 8 * 1024 * 1024

async function analyze(work, source, range = { startSample: 0 }, window = 128) {
  const accumulator = createAnalysis(range, window)
  const recording = await scanWaveform(work, source, maxBytes, undefined, accumulator.add)
  return accumulator.finish(recording)
}

test('legacy CSV computes statistics and a one-sided spectrum with a DC offset', async () => {
  const csvText = '\uFEFF' + csv(256, index => 3 + 2 * Math.sin(2 * Math.PI * index / 16)).replaceAll('\n', '\r\n')
  const work = fixture({ 'signal.csv': csvText })
  const source = { path: 'signal.csv' }
  const analysis = await analyze(work, source)
  const { summary } = analysis
  assert.equal(summary.sampleRateHz, 1024)
  assert.equal(summary.windowSamples, 128)
  assert.equal(summary.binSpacingHz, 8)
  assert.equal(summary.peakHz, 64)
  assert.ok(Math.abs(summary.peakAmplitude - 2) < 0.001)
  assert.ok(Math.abs(summary.stats.rms - Math.sqrt(11)) < 1e-12)
  assert.ok(Math.abs(summary.stats.mean - 3) < 1e-12)
  assert.equal(summary.stats.peakToPeak, 4)
  const plots = createPlotData(summary)
  await scanWaveform(work, source, maxBytes, undefined, plots.add)
  assert.match(renderReport(summary, { toolVersion: 'test' }), /64 Hz/u)
  const plotData = plots.finish()
  assert.ok(plotData.starts.length > 1)
  const svg = renderPlot(analysis, plotData)
  assert.match(svg, /One-sided amplitude spectrum/u)
  assert.match(svg, /Spectrogram/u)
  assert.doesNotMatch(svg, /NaN|Infinity/u)
})

test('DC signal has no detectable peak or occupied bandwidth', async () => {
  const result = await analyze(fixture({ 'dc.csv': csv(8, () => 4) }), { path: 'dc.csv' })
  assert.equal(result.summary.peakHz, null)
  assert.equal(result.summary.occupiedBandwidthHz, null)
  assert.ok(result.frame.psd.every(value => value === 0))
})

test('rejects uneven samples in the selected interval and accepts an even subrange', async () => {
  const work = fixture({ 'spacing.csv': 'time_s,value\n0,1\n1,2\n2,3\n3,4\n8,3' })
  const source = { path: 'spacing.csv' }
  assert.equal((await scanWaveform(work, source, maxBytes)).info.uniform, false)
  await assert.rejects(analyze(work, source), /uniformly spaced/u)
  assert.equal((await analyze(work, source, { startSample: 0, count: 4 })).summary.samples, 4)
  await assert.rejects(analyze(work, source, { startSample: 2, count: 4 }), /outside/u)
})

test('validates CSV numbers and monotonically increasing timestamps', async () => {
  const work = fixture({
    'bad-number.csv': 'time_s,value\n0,1\n1,3\n2,Infinity\n3,4',
    'repeat.csv': 'time_s,value\n0,1\n1,3\n1,2\n3,4',
  })
  await assert.rejects(scanWaveform(work, { path: 'bad-number.csv' }, maxBytes), /line 4/u)
  await assert.rejects(scanWaveform(work, { path: 'repeat.csv' }, maxBytes), /line 4/u)
})

test('uses bounded reads for a recording larger than the former limit and analyzes a selected range', async () => {
  const data = iq(280000, -64, false)
  const work = fixture({ 'iq.bin': data })
  const source = { path: 'iq.bin', sampleRateHz: 1024, byteOrder: 'big' }
  const { summary, frame } = await analyze(work, source, { startSample: 270004, count: 128 })
  assert.ok(work.reads.length > 8)
  assert.equal(work.reads.reduce((length, read) => length + read.length, 0), data.length)
  assert.equal(summary.source.data.sha256, createHash('sha256').update(data).digest('hex'))
  assert.equal(summary.startSeconds, 270004 / 1024)
  assert.equal(summary.peakHz, -64)
  assert.ok(Math.abs(summary.stats.rms - 1) < 1e-7)
  assert.ok(Math.abs(frame.psd.reduce((sum, value) => sum + value, 0) * summary.binSpacingHz - 1) < 1e-5)
  await assert.rejects(scanWaveform(work, { path: 'iq.bin' }, maxBytes), /requires sampleRateHz and byteOrder/u)
  await assert.rejects(scanWaveform(work, { ...source, path: '../outside.bin' }, maxBytes), /inside/u)
})

test('reads timed and untimed I/Q CSV including a line split across byte chunks', async () => {
  const rows = Array.from({ length: 15000 }, (_, index) =>
    Math.cos(2 * Math.PI * index / 16) + ',' + Math.sin(2 * Math.PI * index / 16))
  const work = fixture({
    'untimed.csv': 'I,Q\r\n' + rows.join('\r\n'),
    'timed.csv': 'time_s,I,Q\n' + rows.slice(0, 128).map((row, index) => index / 1024 + ',' + row).join('\n'),
  })
  const { summary } = await analyze(work, { path: 'untimed.csv', sampleRateHz: 1024 })
  assert.equal(summary.samples, rows.length)
  assert.equal(summary.peakHz, 64)
  assert.ok(work.reads.length > 1)
  assert.equal((await analyze(work, { path: 'timed.csv' })).summary.peakHz, 64)
})

test('derives SigMF data layout and center frequency and rejects mixed capture selections', async () => {
  const meta = JSON.stringify({
    global: { 'core:datatype': 'cf32_le', 'core:sample_rate': 1024 },
    captures: [
      { 'core:sample_start': 0, 'core:frequency': 1000000 },
      { 'core:sample_start': 128, 'core:frequency': 2000000 },
    ],
  })
  const work = fixture({ 'x.sigmf-meta': meta, 'x.sigmf-data': iq(256, 64) })
  const source = { path: 'x.sigmf-meta' }
  await assert.rejects(analyze(work, source), /same center frequency/u)
  const { summary } = await analyze(work, { path: 'x.sigmf-data' }, { startSample: 128, count: 128 })
  assert.equal(summary.peakHz, 64)
  assert.equal(summary.centerFrequencyHz, 2000000)
  assert.equal(summary.source.metadata.sha256, createHash('sha256').update(meta).digest('hex'))
  await assert.rejects(scanWaveform(work, { ...source, sampleRateHz: 1 }, maxBytes), /takes sampling rate/u)
})

test('recognizes incompatible observations and applies inclusive comparison thresholds', async () => {
  const work = fixture({
    'base.csv': csv(128, index => Math.cos(2 * Math.PI * index / 16)),
    'next.csv': csv(128, index => Math.cos(2 * Math.PI * index / 8)),
  })
  const base = (await analyze(work, { path: 'base.csv', unit: 'V' })).summary
  const next = (await analyze(work, { path: 'next.csv' })).summary
  assert.equal(compareWaveforms(base, next, {}).status, 'insufficient_data')
  assert.equal(compareWaveforms(base, next, { maxRmsDelta: 0.1 }).status, 'insufficient_data')
  assert.equal(compareWaveforms(base, next, { maxPeakShiftHz: 64 }).status, 'pass')
  const verdict = compareWaveforms(base, next, { maxPeakShiftHz: 63 })
  assert.equal(verdict.status, 'fail')
  assert.equal(verdict.checks[0].delta, 64)
})

test('rejects truncated binary samples and observes cancellation and freshness', async () => {
  const source = { path: 'x.bin', sampleRateHz: 1024, byteOrder: 'little' }
  const broken = fixture({ 'x.bin': iq(128, 64).subarray(0, -1) })
  await assert.rejects(scanWaveform(broken, source, maxBytes), /incomplete sample/u)
  const work = fixture({ 'x.bin': iq(128, 64) })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(scanWaveform(work, source, maxBytes, controller.signal), { name: 'AbortError' })
  await assert.rejects(scanWaveform(work, source, maxBytes, undefined, index => {
    if (index === 12) work.files.set('/work/x.bin', iq(128, 128))
  }), /changed during reading/u)
})

test('visualizes a signed baseband tone with paired samples and a common waterfall reference', async () => {
  const source = { path: 'x.bin', sampleRateHz: 1024, byteOrder: 'little', unit: 'V' }
  const work = fixture({ 'x.bin': iq(2048, -64) })
  const raw = await analyze(work, source, { startSample: 16, count: 1024 })
  const collector = createPlotData(raw.summary, true)
  await scanWaveform(work, source, maxBytes, undefined, collector.add)
  const { evidence, figures } = visualizeRecording(raw, collector.finish())
  assert.deepEqual(evidence.range, { startSample: 16, count: 1024 })
  assert.equal(evidence.pointKind, 'raw-iq')
  assert.equal(evidence.points, 1024)
  assert.equal(evidence.spectrum.peakFrequency, -64)
  assert.equal(evidence.waterfall.frameStartElapsedSeconds[0], 0)
  assert.ok(evidence.waterfall.frames > 1)
  assert.deepEqual(figures.map(([file]) => file), ['constellation.svg', 'spectrum.svg', 'waterfall.svg'])
  assert.match(figures[0][1], /Raw I\/Q sample scatter/u)
  assert.match(figures[2][1], /strongest window bin/u)
  assert.doesNotMatch(figures.map(([, svg]) => svg).join(''), /NaN|Infinity/u)
})

test('redraws a symbol diagnostic or the latest aligned Dashboard replay rows', async () => {
  const payload = { constellation: [[-1, 1], [1, -1]], spectrum: { curve: [[-0.5, -15], [0, 0], [0.25, -20]] } }
  const snapshot = (t, center_hz) => ({ snapshot: { t, constellation: payload.constellation, spectrum: {
    freqs: [-0.5, -0.1, 0.12, 0.4], psd_db: [-10, -18, 0, -35], span_hz: 1000, center_hz,
  } } })
  const frames = [snapshot(1, 2000000), snapshot(2, 1000000), snapshot(3, 1000000)]
  const work = fixture({ 'diagnostics.json': JSON.stringify(payload), 'dashboard.json': JSON.stringify({ frames }) })
  const diagnostic = visualizeSnapshot('single-carrier', await readWaveformJson(work, 'diagnostics.json', 4096))
  assert.equal(diagnostic.evidence.spectrum.frequencyUnit, 'cycles/symbol')
  assert.deepEqual(diagnostic.figures.map(([file]) => file), ['constellation.svg', 'spectrum.svg'])
  const replay = visualizeSnapshot('dashboard', await readWaveformJson(work, 'dashboard.json', 4096))
  assert.equal(replay.evidence.centerFrequencyHz, 1000000)
  assert.equal(replay.evidence.spectrum.peakFrequency, 120)
  assert.deepEqual(replay.evidence.waterfall.trials, [2, 3])
  assert.equal(replay.evidence.waterfall.skippedEarlierFrames, 1)
  assert.match(replay.figures[2][1], /each trial’s own reference/u)
  const oneFrame = visualizeSnapshot('dashboard', { data: frames[2].snapshot, source: replay.evidence.data })
  assert.equal(oneFrame.evidence.waterfall, null)
})

test('rejects incomplete JSON and non-increasing frequency bins before drawing', async () => {
  const work = fixture({ 'broken.json': '{"constellation":' })
  await assert.rejects(readWaveformJson(work, 'broken.json', 4096), /complete UTF-8 JSON/u)
  await assert.rejects(readWaveformJson(work, 'broken.json', 3), /input limit/u)
  await assert.rejects(readWaveformJson(work, '../outside.json', 4096), /inside/u)
  assert.throws(() => visualizeSnapshot('dashboard', {
    data: { constellation: [[1, 1]], spectrum: { freqs: [0, 0], psd_db: [-2, 0] } },
  }), /strictly increasing/u)
})
