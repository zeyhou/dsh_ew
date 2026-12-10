/** Translate recorded and recovered signal evidence into standalone visualization artifacts. */
import { WaveformInputError } from './input.js'
import { constellationPlot, spectrumPlot, waterfallPlot } from './single-carrier/plots.js'

/** Maximum size of one JSON snapshot accepted by the visualization format. */
export const visualizationJsonMaxBytes = 4 * 1024 * 1024
const floor = -80
const symbolFrequency = 'Normalized frequency (cycles/symbol)'
const relativeMethod = 'strongest supplied bin = 0 dB'
const figureNames = ['constellation.svg', 'spectrum.svg', 'waterfall.svg']

function requireInput(condition, message) {
  if (!condition) throw new WaveformInputError(message)
}

function pairs(values, test) {
  return Array.isArray(values) && values.length <= 8192 && values.every(value =>
    Array.isArray(value) && value.length === 2 && value.every(Number.isFinite) && test(...value))
}

function maximumBin(values, get) {
  return values.reduce((best, value, index) => get(value) > get(values[best]) ? index : best, 0)
}

function displayBins(curve) {
  if (curve.length <= 1024) return curve
  const output = []
  for (let i = 0; i < 1024; i++) {
    const start = Math.floor(i * curve.length / 1024)
    const end = Math.floor((i + 1) * curve.length / 1024)
    const slice = curve.slice(start, end)
    output.push(slice[maximumBin(slice, point => point[1])])
  }
  return output
}

function makeFigures(points, curve, axis, evidence, shortTime) {
  const files = []
  if (points.length) {
    files.push([figureNames[0], constellationPlot(points, axis.constellation)])
  }
  if (curve.length) {
    const index = maximumBin(curve, point => point[1])
    const hasPeak = evidence.hasDetectablePeak !== false
    const relative = curve.map(([freq, db]) => [freq, hasPeak ? Math.max(floor, db - curve[index][1]) : floor])
    const peak = hasPeak ? relative[index] : undefined
    files.push([figureNames[1], spectrumPlot(displayBins(relative), { ...axis.spectrum, floor, peak })])
    evidence.spectrum = {
      bins: curve.length, frequencyUnit: axis.frequencyUnit, displayRange: [floor, 0],
      reference: hasPeak ? relativeMethod : null, peakFrequency: peak?.[0] ?? null,
    }
  }
  if (shortTime) {
    files.push([figureNames[2], waterfallPlot(shortTime.rows, shortTime.axis)])
  }
  return { evidence, figures: files }
}

function recordingHistory(plots, low, high, time) {
  const reference = plots.psd.reduce((highest, row) => Math.max(highest, ...row), 0)
  const rows = plots.psd.map(row => row.map(power => power > 0 ? 10 * Math.log10(power / reference) : -70))
  const frequencies = rows[0].map((_, index) => plots.startHz + index * plots.binSpacingHz)
  return { rows, axis: { low, high, frequencies, time,
    title: 'Short-time PSD waterfall', frequencyLabel: 'Frequency offset (Hz)',
    timeLabel: 'Elapsed time (s), latest at top', referenceLabel: '−70 to 0 dB relative to the strongest window bin' } }
}

/**
 * Render visualization artifacts from validated samples and their spectrum.
 * @param {object} analysis - Existing waveform analysis result.
 * @param {object} plots - Short-time spectra and optional raw I/Q coordinates.
 * @returns {object} SVG figures and their measurement metadata.
 */
export function visualizeRecording({ summary, frame }, plots) {
  const low = frame.startHz
  const high = summary.sampleRateHz / 2
  const reference = frame.psd.reduce((current, power) => Math.max(current, power), 0)
  const curve = Array.from(frame.psd, (power, i) => [low + i * frame.binSpacingHz,
    reference && power > 0 ? Math.max(floor, 10 * Math.log10(power / reference)) : floor])
  const seconds = plots.starts.map(start => (start - summary.range.startSample) / summary.sampleRateHz)
  const waterfall = seconds.length > 1
  const evidence = {
    kind: 'recording', data: summary.source.data, metadata: summary.source.metadata, range: summary.range,
    sampleRateHz: summary.sampleRateHz, centerFrequencyHz: summary.centerFrequencyHz,
    windowSamples: summary.windowSamples, fftSize: summary.fftSize, binSpacingHz: frame.binSpacingHz,
    spectralWindow: 'Hann with weighted-mean removal',
    pointKind: plots.iq ? 'raw-iq' : null, points: plots.iq?.length ?? 0,
    pointSelection: plots.iq ? 'evenly spaced across selected samples' : null, hasDetectablePeak: reference > 0,
    waterfall: waterfall ? { frames: seconds.length, frameStartElapsedSeconds: seconds, windowSamples: plots.windowSamples,
      reference: 'strongest bin across all short-time windows = 0 dB', displayRange: [-70, 0] } : null,
  }
  const axis = {
    constellation: { samples: true, unit: summary.source.unit },
    spectrum: { low, high, label: 'Frequency offset (Hz)', title: 'Recording PSD' },
    frequencyUnit: 'Hz (baseband offset)',
  }
  return makeFigures(plots.iq ?? [], curve, axis, evidence, waterfall ? recordingHistory(plots, low, high, seconds) : undefined)
}

function dashboardCurve(spectrum) {
  const { freqs, psd_db: levels } = spectrum ?? {}
  if (!Array.isArray(freqs) || !Array.isArray(levels) || freqs.length !== levels.length || freqs.length > 8192) return undefined
  return freqs.map((frequency, index) => [frequency, levels[index]])
}

function dashboardHistory(frames, snapshot, frequencies, { low, high, label }) {
  const times = []
  const rows = []
  const { freqs, span_hz: span, center_hz: center } = snapshot.spectrum
  for (const entry of frames.slice(-96).reverse()) {
    const frame = entry?.snapshot
    const spectrum = frame?.spectrum
    if (!Number.isSafeInteger(frame?.t) || (times.length && frame.t >= times.at(-1))
      || spectrum?.span_hz !== span || spectrum?.center_hz !== center
      || !Array.isArray(spectrum?.freqs) || spectrum.freqs.length !== freqs.length
      || !spectrum.freqs.every((frequency, i) => frequency === freqs[i])
      || !Array.isArray(spectrum.psd_db) || spectrum.psd_db.length !== freqs.length
      || !spectrum.psd_db.every(db => Number.isFinite(db) && Math.abs(db) <= 300)) break
    rows.push(spectrum.psd_db)
    times.push(frame.t)
  }
  if (rows.length < 2) return undefined
  const time = times.reverse()
  const evidence = { frames: rows.length, trials: time, skippedEarlierFrames: frames.length - rows.length,
    reference: 'per-observation producer reference', displayRange: [-70, 0] }
  return { rows: rows.reverse(), evidence, axis: { low, high, frequencies, time,
    title: 'Dashboard trial waterfall', frequencyLabel: label, timeLabel: 'Trial number, latest at top',
    referenceLabel: '−70 to 0 dB using each trial’s own reference' } }
}

/**
 * Validate and redraw a single-carrier diagnostic, Dashboard snapshot or Dashboard replay.
 * @param {'single-carrier'|'dashboard'} kind - Selected producer schema.
 * @param {object} json - Parsed artifact and source fingerprint.
 * @returns {object} SVG figures and their measurement metadata.
 */
export function visualizeSnapshot(kind, { data, source }) {
  const dashboard = kind === 'dashboard'
  const frames = dashboard && Array.isArray(data?.frames) ? data.frames : undefined
  const snapshot = frames ? frames.at(-1)?.snapshot : data
  const active = snapshot?.spectrum
  const points = snapshot?.constellation
  requireInput(pairs(points, (i, q) => Math.abs(i) <= 1e100 && Math.abs(q) <= 1e100),
    'The input needs a constellation array of finite [I, Q] pairs.')
  const curve = dashboard ? dashboardCurve(active) : active?.curve
  requireInput(pairs(curve, (frequency, db) => frequency >= -0.5 && frequency <= 0.5 && Math.abs(db) <= 300)
    && curve.every(([freq], i) => i === 0 || freq > curve[i - 1][0]),
  'Spectrum bins must be finite and strictly increasing in normalized frequency, with finite dB values.')
  requireInput(points.length || curve.length >= 2, 'The input has no drawable constellation or spectrum.')
  requireInput(curve.length !== 1, 'A spectrum needs at least two frequency bins.')
  const span = dashboard ? active.span_hz ?? null : null
  const center = dashboard ? active.center_hz ?? null : null
  requireInput(span === null || (Number.isFinite(span) && span >= 1e-9 && span <= 1e12),
    'Dashboard span_hz must be a positive finite frequency span.')
  requireInput(center === null || (Number.isFinite(center) && Math.abs(center) <= 1e12),
    'Dashboard center_hz must be a finite frequency in Hz.')
  const frequencyLabel = span ? 'Frequency offset (Hz)' : dashboard ? 'Normalized frequency (cycles/sample)' : symbolFrequency
  const frequencyUnit = span ? 'Hz (offset, from snapshot span)' : dashboard ? 'cycles/sample' : 'cycles/symbol'
  const axis = {
    spectrum: { low: -(span ?? 1) / 2, high: (span ?? 1) / 2, label: frequencyLabel,
      title: dashboard ? 'Dashboard snapshot spectrum' : 'Recovered-symbol spectrum' },
    frequencyUnit,
  }
  const scaled = span ? curve.map(([frequency, db]) => [frequency * span, db]) : curve
  const history = frames && scaled.length >= 2
    ? dashboardHistory(frames, snapshot, scaled.map(([frequency]) => frequency), axis.spectrum) : undefined
  const evidence = {
    kind, data: source, pointKind: 'recovered-symbols', points: points.length,
    sourceSpanHz: span, centerFrequencyHz: center, waterfall: history?.evidence ?? null,
  }
  return makeFigures(points, scaled, axis, evidence, history)
}
