/** Waveform Tool registration, workspace artifacts and background batch processing. */
import { randomUUID } from 'node:crypto'
import { FsError } from '@deepseek-ai/dsh-fs'
import { ToolArgsError, ToolContextUnavailableError, defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import manifest from './package.json' with { type: 'json' }
import { compareWaveforms, createAnalysis, createPlotData } from './analysis.js'
import { captureFrequency, readWaveformJson, scanWaveform, WaveformInputError } from './input.js'
import { renderPlot, renderReport } from './report.js'
import { visualizationJsonMaxBytes, visualizeRecording, visualizeSnapshot } from './visualization.js'

/** Stable Loader identity. */
export const name = 'embodied-waveform'

/** Host services used by this preset. */
export const inject = ['tools', 'fs', 'sandboxPolicy', 'jobs']

/** Byte limit per recording, leading FFT size limit and recordings per job. */
export const Config = z.object({
  maxBytes: z.number().min(1).max(8589934592).default(1073741824),
  maxSpectrumSamples: z.number().min(4).max(65536).default(4096),
  maxBatchFiles: z.number().min(1).max(128).default(32),
  analysisTimeoutMs: z.number().min(1000).max(1800000).default(300000),
})

const text = { type: 'string', required: true }
const number = { type: 'number', required: true }
const integer = { type: 'integer', required: true }
const boolean = { type: 'boolean', required: true }
const optionalNumber = { type: 'number' }
const optionalInteger = { type: 'integer' }
const fields = properties => ({ type: 'object', additionalProperties: false, properties })
const object = properties => ({ ...fields(properties), required: true })
const nullable = schema => ({ oneOf: [schema, { type: 'null' }], required: true })
const requiredArray = items => ({ type: 'array', items, required: true })
const choice = (enumeration, description) => ({ type: 'string', enum: enumeration, description })
const verdict = { type: 'string', enum: ['pass', 'fail', 'insufficient_data'], required: true }

const sourceArgs = {
  path: { ...text, description: 'Recording path relative to the Session workspace.' },
  format: choice(['auto', 'csv', 'iq-f32', 'sigmf'], 'Defaults to detecting format from the file extension.'),
  sampleRateHz: { ...optionalNumber, description: 'Required for raw I/Q and I,Q CSV without time_s. Omit for timed CSV and SigMF.' },
  byteOrder: choice(['little', 'big'], 'Required for raw interleaved float32 I/Q.'),
  unit: { type: 'string', description: 'Amplitude unit as recorded or calibrated, for example V or counts.' },
}
const intervalArgs = {
  range: {
    ...fields({
      startSample: { ...integer, description: 'Zero-based index of the first sample.' },
      count: { ...optionalInteger, description: 'At least four samples. Omit to continue to the end.' },
    }),
    description: 'Omit to analyze the entire recording.',
  },
  spectrumSamples: { ...optionalInteger, description: 'Leading samples of the selected interval used for the FFT. Omit for the profile default.' },
}
const limitArgs = {
  maxPeakShiftHz: optionalNumber, maxBandwidthDeltaHz: optionalNumber, maxRmsDelta: optionalNumber,
}
const thresholdArg = {
  ...fields(limitArgs),
  description: 'Maximum absolute deltas by metric. RMS needs the same explicit unit for both sources.',
}
const timeInfo = {
  samples: integer, startSeconds: number, endSeconds: number, intervalSeconds: number,
  sampleRateHz: number, uniform: boolean,
}
const fileSchema = fields({ path: text, bytes: integer, sha256: text })
const sourceSchema = object({
  format: text, datatype: text, complex: boolean, unit: nullable({ type: 'string' }),
  data: { ...fileSchema, required: true }, metadata: nullable(fileSchema),
})
const summaryFields = {
  ...timeInfo, source: sourceSchema, range: object({ startSample: integer, count: integer }),
  stats: object({ min: number, max: number, peakToPeak: number, mean: number, rms: number }),
  windowSamples: integer, fftSize: integer, spectrumStartHz: number, binSpacingHz: number,
  peakHz: nullable({ type: 'number' }), peakAmplitude: nullable({ type: 'number' }),
  peakPowerSpectralDensity: nullable({ type: 'number' }), spectralPower: number,
  occupiedBandwidthHz: nullable({ type: 'number' }), centerFrequencyHz: nullable({ type: 'number' }),
}
const comparisonFields = {
  status: verdict,
  checks: requiredArray(fields({
    metric: text, baseline: nullable({ type: 'number' }), candidate: nullable({ type: 'number' }),
    delta: nullable({ type: 'number' }), tolerance: nullable({ type: 'number' }),
    status: { type: 'string', enum: ['pass', 'fail', 'insufficient_data', 'not_evaluated'], required: true },
    reason: nullable({ type: 'string' }),
  })),
}

function output(properties) {
  return { schema: fields(properties), render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }
}

function boundedString(value, max) {
  return value.length <= max && !/[\x00-\x1F\x7F]/u.test(value)
}

function validateSource(spec) {
  if (!spec.path.trim() || !boundedString(spec.path, 1024)) throw new ToolArgsError(['Supply a workspace-relative path of at most 1024 characters.'])
  if (spec.unit !== undefined && !boundedString(spec.unit, 48)) throw new ToolArgsError(['Use a single-line amplitude unit of at most 48 characters.'])
}

function resolveInterval({ range = { startSample: 0 }, spectrumSamples }, config) {
  const { startSample, count } = range
  if (!Number.isSafeInteger(startSample) || startSample < 0 || (count !== undefined
    && (!Number.isSafeInteger(count) || count < 4 || !Number.isSafeInteger(startSample + count)))) {
    throw new ToolArgsError(['Use a non-negative sample start and at least four samples when providing a count.'])
  }
  const windowLimit = spectrumSamples ?? config.maxSpectrumSamples
  if (!Number.isSafeInteger(windowLimit) || windowLimit < 4 || windowLimit > config.maxSpectrumSamples) {
    throw new ToolArgsError(['spectrumSamples must be an integer from 4 to ' + config.maxSpectrumSamples + '.'])
  }
  return { range, windowLimit }
}

function validateThresholds(thresholds) {
  if (Object.values(thresholds).some(value => !Number.isFinite(value) || value < 0)) {
    throw new ToolArgsError(['Comparison thresholds must be finite, non-negative numbers.'])
  }
}

function pretty(value) {
  return JSON.stringify(value, null, 2) + '\n'
}

function csvCell(value) {
  const raw = String(value ?? '')
  const safe = typeof value === 'string' && /^\s*[=+\-@\t\r]/u.test(raw) ? "'" + raw : raw
  return '"' + safe.replaceAll('"', '""') + '"'
}

function batchCsv(rows) {
  const header = ['path', 'status', 'peakHz', 'occupiedBandwidthHz', 'rms', 'verdict', 'error']
  const cells = rows.map(({ path, status, summary, comparison, error }) =>
    [path, status, summary?.peakHz, summary?.occupiedBandwidthHz, summary?.stats.rms, comparison?.status, error?.message])
  return [header, ...cells].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

function methodOf({ range, windowLimit }) {
  return { toolVersion: manifest.version, analysisVersion: 1, range, windowLimit,
    fft: 'symmetric Hann, remove weighted DC, zero-pad to power of two',
    psd: 'Hann squared-weight normalization, power per Hz', bandwidthFraction: 0.99 }
}

function errorRecord(error) {
  if (error instanceof WaveformInputError) return { code: 'INVALID_RECORDING', message: error.message }
  if (error instanceof FsError && error.code !== 'FS_ABORTED') return { code: error.code, message: 'DSH could not read this recording (' + error.code + ').' }
  throw error
}

/**
 * Register waveform tools with the current preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Scoped Host context.
 * @param {object} config - Validated input, spectrum, batch and execution limits.
 */
export function apply(ctx, config) {
  if (!Object.values(config).every(Number.isSafeInteger)) throw new RangeError('Waveform tool limits must be integers.')

  async function workspace(exec) {
    const session = exec.agent?.session
    const cwd = session?.header.cwd
    if (cwd === undefined) throw new ToolContextUnavailableError('Open a workspace before analyzing a waveform.')
    const root = await ctx.fs.resolve(cwd, { cwd, signal: exec.signal })
    return { fs: ctx.fs, root, cwd, session }
  }

  async function action(run) {
    try {
      return await run()
    } catch (error) {
      if (error instanceof WaveformInputError) throw new ToolArgsError([error.message])
      throw error
    }
  }

  async function analyze(work, spec, options, signal) {
    const analysis = createAnalysis(options.range, options.windowLimit)
    const recording = await scanWaveform(work, spec, config.maxBytes, signal, analysis.add)
    return analysis.finish(recording)
  }

  async function analyzeWithPlots(work, args, options, signal, captureIq = false) {
    const analysis = await action(() => analyze(work, args, options, signal))
    const plotData = createPlotData(analysis.summary, captureIq)
    const reread = await action(() => scanWaveform(work, args, config.maxBytes, signal, plotData.add))
    const { source } = analysis.summary
    if (reread.source.data.sha256 !== source.data.sha256 || reread.source.metadata?.sha256 !== source.metadata?.sha256) {
      throw new ToolArgsError(['The recording changed while generating plots. Retry after acquisition finishes.'])
    }
    return { analysis, plots: plotData.finish() }
  }

  async function writeArtifacts({ fs, cwd, root, session }, directory, artifacts, signal) {
    const options = { cwd, signal }
    const run = await fs.resolve(directory, options)
    if (!fs.contains(root, run)) throw new ToolArgsError(['Choose a workspace with a local waveform-results directory.'])
    const policy = ctx.sandboxPolicy.resolve({ session })
    const files = []
    for (const [file, content] of artifacts) {
      const relativePath = directory + '/' + file
      const target = await fs.resolve(relativePath, options)
      if (!fs.contains(run, target)) throw new ToolArgsError(['The report file resolved outside its run directory.'])
      try {
        await fs.writeText(target, content, { kind: 'createIfAbsent' }, signal, policy)
      } catch (error) {
        if (!(error instanceof FsError) || files.length === 0) throw error
        throw new FsError('Report incomplete at ' + directory + '. Generated: ' + files.join(', '), error.code, { cause: error })
      }
      files.push(relativePath)
    }
    return files
  }

  ctx.tools.register(defineTool({
    name: 'waveform_inspect',
    description: 'Validate a waveform recording and return its format, sample timing and file fingerprints.',
    parameters: sourceArgs,
    timeoutMs: config.analysisTimeoutMs,
    output: output({ ...timeInfo, source: sourceSchema, captureSegments: integer, centerFrequencyHz: nullable({ type: 'number' }) }),
    async execute(args, exec) {
      validateSource(args)
      const work = await workspace(exec)
      const { info, source, captures } = await action(() => scanWaveform(work, args, config.maxBytes, exec.signal))
      return { ...info, source, captureSegments: captures.length, centerFrequencyHz: captureFrequency(captures, 0, info.samples).frequency }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'waveform_analyze',
    description: 'Calculate waveform statistics and estimate the dominant frequency and occupied bandwidth in a sample interval.',
    parameters: { ...sourceArgs, ...intervalArgs },
    timeoutMs: config.analysisTimeoutMs,
    output: output(summaryFields),
    async execute(args, exec) {
      validateSource(args)
      const options = resolveInterval(args, config)
      const work = await workspace(exec)
      return (await action(() => analyze(work, args, options, exec.signal))).summary
    },
  }))

  ctx.tools.register(defineTool({
    name: 'waveform_report',
    description: 'Write a waveform report, analysis JSON, spectrum, power spectral density and spectrogram for a sample interval.',
    parameters: { ...sourceArgs, ...intervalArgs },
    timeoutMs: config.analysisTimeoutMs,
    output: output({ ...summaryFields, files: requiredArray({ type: 'string' }) }),
    async execute(args, exec) {
      validateSource(args)
      const options = resolveInterval(args, config)
      const work = await workspace(exec)
      const { analysis, plots } = await analyzeWithPlots(work, args, options, exec.signal)
      const { summary, frame } = analysis
      const method = methodOf(options)
      const { values: _overview, ...spectrogram } = plots
      const artifacts = [
        ['results.json', pretty({ schema: 1, input: args.path, ...summary, method,
          spectrumAmplitudeByBin: Array.from(frame.amplitude), powerSpectralDensityByBin: Array.from(frame.psd), spectrogram })],
        ['plots.svg', renderPlot(analysis, plots)],
        ['report.md', renderReport(summary, method)],
      ]
      const files = await writeArtifacts(work, 'waveform-results/' + randomUUID(), artifacts, exec.signal)
      return { ...summary, files }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'waveform_visualize',
    description: 'Write standalone I/Q scatter or constellation, relative PSD, and available recording waterfall plots.',
    parameters: {
      ...sourceArgs, ...intervalArgs,
      path: { ...text, description: 'Workspace-relative recording, single-carrier diagnostics JSON, or Dashboard snapshot or replay JSON.' },
      kind: choice(['recording', 'single-carrier', 'dashboard'], 'Defaults to recording. Select single-carrier for diagnostics.json and dashboard for telemetry snapshots or replays. Format and sample options apply to recordings only.'),
    },
    timeoutMs: config.analysisTimeoutMs,
    output: output({ kind: text, files: requiredArray({ type: 'string' }),
      points: integer, peakFrequency: nullable({ type: 'number' }), frequencyUnit: nullable({ type: 'string' }),
      waterfallFrames: integer }),
    async execute({ kind = 'recording', ...args }, exec) {
      validateSource(args)
      const work = await workspace(exec)
      let result
      if (kind === 'recording') {
        const options = resolveInterval(args, config)
        const { analysis, plots } = await analyzeWithPlots(work, args, options, exec.signal, true)
        result = visualizeRecording(analysis, plots)
      } else {
        if (Object.keys(args).some(key => key !== 'path')) throw new ToolArgsError(['Supply only path and kind for a completed JSON snapshot.'])
        const input = await action(() => readWaveformJson(work, args.path,
          Math.min(config.maxBytes, visualizationJsonMaxBytes), exec.signal))
        result = await action(() => visualizeSnapshot(kind, input))
      }
      const { evidence, figures } = result
      const metadata = { schema: 1, toolVersion: manifest.version, ...evidence, figures: figures.map(([file]) => file) }
      const files = await writeArtifacts(work, 'waveform-results/' + randomUUID(),
        [...figures, ['visualization.json', pretty(metadata)]], exec.signal)
      return { kind, files, points: evidence.points, peakFrequency: evidence.spectrum?.peakFrequency ?? null,
        frequencyUnit: evidence.spectrum?.frequencyUnit ?? null,
        waterfallFrames: evidence.waterfall?.frames ?? 0 }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'waveform_compare',
    description: 'Compare two recordings on the same sample interval and evaluate absolute tolerances for peak frequency, bandwidth and RMS.',
    parameters: { baseline: object(sourceArgs), candidate: object(sourceArgs), ...intervalArgs, thresholds: thresholdArg },
    timeoutMs: config.analysisTimeoutMs,
    output: output({ ...comparisonFields, baseline: object(summaryFields), candidate: object(summaryFields) }),
    async execute({ baseline, candidate, thresholds = {}, ...interval }, exec) {
      validateSource(baseline)
      validateSource(candidate)
      validateThresholds(thresholds)
      const options = resolveInterval(interval, config)
      const work = await workspace(exec)
      const previous = (await action(() => analyze(work, baseline, options, exec.signal))).summary
      const current = (await action(() => analyze(work, candidate, options, exec.signal))).summary
      return { ...compareWaveforms(previous, current, thresholds), baseline: previous, candidate: current }
    },
  }))

  async function runBatch({ recordings, baseline, thresholds, options, work, directory }, signal, job) {
    const reference = baseline ? (await analyze(work, baseline, options, signal)).summary : null
    const rows = []
    for (const recording of recordings) {
      signal.throwIfAborted()
      job.updateProgress('Waveform analysis ' + (rows.length + 1) + '/' + recordings.length)
      try {
        const { summary } = await analyze(work, recording, options, signal)
        const comparison = reference ? compareWaveforms(reference, summary, thresholds) : null
        rows.push({ path: recording.path, status: 'analyzed', summary, comparison })
      } catch (error) {
        signal.throwIfAborted()
        rows.push({ path: recording.path, status: 'error', error: errorRecord(error) })
      }
    }
    signal.throwIfAborted()
    const files = await writeArtifacts(work, directory, [
      ['batch.csv', batchCsv(rows)],
      ['batch.json', pretty({ schema: 1, method: methodOf(options), baseline: reference, thresholds, results: rows })],
    ], signal)
    const counts = { analyzed: 0, error: 0, pass: 0, fail: 0, insufficient_data: 0 }
    for (const row of rows) {
      counts[row.status]++
      if (row.comparison) counts[row.comparison.status]++
    }
    return { counts, files }
  }

  ctx.tools.register(defineTool({
    name: 'waveform_batch',
    description: 'Start a cancellable background job to analyze recordings and write CSV and JSON summaries with per-file results.',
    parameters: { recordings: requiredArray(fields(sourceArgs)), baseline: fields(sourceArgs), thresholds: thresholdArg, ...intervalArgs },
    output: output({ jobId: text, count: integer, directory: text }),
    async execute({ recordings, baseline, thresholds = {}, ...interval }, exec) {
      if (recordings.length === 0 || recordings.length > config.maxBatchFiles) {
        throw new ToolArgsError(['Provide 1 to ' + config.maxBatchFiles + ' recordings.'])
      }
      if (!baseline && Object.keys(thresholds).length) throw new ToolArgsError(['Provide a baseline to apply batch thresholds.'])
      for (const source of recordings) validateSource(source)
      if (baseline) validateSource(baseline)
      validateThresholds(thresholds)
      const options = resolveInterval(interval, config)
      const work = await workspace(exec)
      exec.signal?.throwIfAborted()
      const directory = 'waveform-results/' + randomUUID()
      const jobId = ctx.jobs.start({
        kind: 'waveform',
        label: 'Analyze ' + recordings.length + ' waveform recordings',
        owner: exec.agent.id,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
        run(job) {
          const controller = new AbortController()
          const done = runBatch({ recordings, baseline, thresholds, options, work, directory }, controller.signal, job)
            .then(result => ({ status: 'completed', result: JSON.stringify(result) }))
            .catch(error => controller.signal.aborted
              ? { status: 'killed' }
              : { status: 'failed', detail: String(error.message ?? error).slice(0, 512) })
          return { cancel: () => controller.abort(), done }
        },
      })
      return { jobId, count: recordings.length, directory }
    },
  }))
}
