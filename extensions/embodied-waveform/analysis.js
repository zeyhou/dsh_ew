/** Streaming interval statistics and bounded real/complex spectral analysis. */
import { captureFrequency, createTiming, WaveformInputError } from './input.js'

function fft(real, imaginary) {
  for (let index = 1, reversed = 0; index < real.length; index++) {
    let bit = real.length >> 1
    while (reversed & bit) {
      reversed ^= bit
      bit >>= 1
    }
    reversed ^= bit
    if (index < reversed) {
      const savedReal = real[index]
      const savedImaginary = imaginary[index]
      real[index] = real[reversed]
      imaginary[index] = imaginary[reversed]
      real[reversed] = savedReal
      imaginary[reversed] = savedImaginary
    }
  }
  for (let width = 2; width <= real.length; width *= 2) {
    const half = width / 2
    for (let offset = 0; offset < half; offset++) {
      const angle = -2 * Math.PI * offset / width
      const cosine = Math.cos(angle)
      const sine = Math.sin(angle)
      for (let left = offset; left < real.length; left += width) {
        const right = left + half
        const re = real[right] * cosine - imaginary[right] * sine
        const im = real[right] * sine + imaginary[right] * cosine
        real[right] = real[left] - re
        imaginary[right] = imaginary[left] - im
        real[left] += re
        imaginary[left] += im
      }
    }
  }
}

function spectralFrame(i, q, sampleRateHz, complex) {
  const n = i.length
  const fftSize = 2 ** Math.ceil(Math.log2(n))
  const real = new Float64Array(fftSize)
  const imaginary = new Float64Array(fftSize)
  let windowSum = 0
  let windowEnergy = 0
  let weightedI = 0
  let weightedQ = 0
  let varying = false
  for (let index = 0; index < n; index++) {
    const weight = (1 - Math.cos(2 * Math.PI * index / (n - 1))) / 2
    real[index] = weight
    windowSum += weight
    windowEnergy += weight ** 2
    weightedI += weight * i[index]
    weightedQ += weight * q[index]
    varying ||= i[index] !== i[0] || q[index] !== q[0]
  }
  if (varying) {
    const meanI = weightedI / windowSum
    const meanQ = weightedQ / windowSum
    for (let index = 0; index < n; index++) {
      const weight = real[index]
      real[index] = (i[index] - meanI) * weight
      imaginary[index] = (q[index] - meanQ) * weight
    }
    fft(real, imaginary)
  }
  const half = fftSize / 2
  const bins = complex ? fftSize : half + 1
  const binSpacingHz = sampleRateHz / fftSize
  const startHz = complex ? -sampleRateHz / 2 : 0
  const amplitude = new Float64Array(bins)
  const psd = new Float64Array(bins)
  let peakBin = -1
  for (let bin = 0; varying && bin < bins; bin++) {
    const frequencyIndex = complex ? (bin + half) % fftSize : bin
    if (frequencyIndex === 0) continue
    const amplitudeFactor = complex || bin === half ? 1 : 2
    const magnitude = Math.hypot(real[frequencyIndex], imaginary[frequencyIndex])
    amplitude[bin] = amplitudeFactor * magnitude / windowSum
    psd[bin] = amplitudeFactor * magnitude ** 2 / (sampleRateHz * windowEnergy)
    if (amplitude[bin] > (amplitude[peakBin] ?? 0)) peakBin = bin
  }
  return { fftSize, startHz, binSpacingHz, amplitude, psd, peakBin }
}

function occupiedBandwidth(frame) {
  const total = frame.psd.reduce((sum, value) => sum + value, 0)
  if (total === 0) return null
  function edge(fraction) {
    let cumulative = 0
    for (const [index, value] of frame.psd.entries()) {
      cumulative += value
      if (cumulative >= total * fraction) {
        return frame.startHz + (index - 0.5 + (total * fraction - cumulative + value) / value) * frame.binSpacingHz
      }
    }
    return frame.startHz + (frame.psd.length - 0.5) * frame.binSpacingHz
  }
  return edge(0.995) - edge(0.005)
}

/**
 * Collect statistics over the selected interval and retain its leading FFT window.
 * @param {{startSample: number, count?: number}} range - Zero-based range in the dataset.
 * @param {number} windowLimit - Maximum number of samples retained for the spectrum.
 * @returns {object} Sample consumer and finalizer.
 */
export function createAnalysis(range, windowLimit) {
  const end = range.count === undefined ? Infinity : range.startSample + range.count
  const timing = createTiming()
  const firstI = new Float64Array(windowLimit)
  const firstQ = new Float64Array(windowLimit)
  let min = Infinity
  let max = -Infinity
  let sum = 0
  let squares = 0
  let selected = 0

  function add(index, time, i, q) {
    if (index < range.startSample || index >= end) return
    timing.add(time, index)
    const value = q === undefined ? i : Math.hypot(i, q)
    min = Math.min(min, value)
    max = Math.max(max, value)
    sum += value
    squares += value * value
    if (selected < windowLimit) {
      firstI[selected] = i
      firstQ[selected] = q ?? 0
    }
    selected++
  }

  function finish(recording) {
    if (range.startSample >= recording.info.samples || end !== Infinity && end > recording.info.samples) {
      throw new WaveformInputError('The requested sample interval extends outside the recording.')
    }
    const info = timing.info(recording.declaredRate)
    if (!info.uniform) throw new WaveformInputError('The selected timestamps are not uniformly spaced. Select a uniform interval or resample it first.')
    const { frequency, mixed } = captureFrequency(recording.captures, range.startSample, range.startSample + selected)
    if (mixed) throw new WaveformInputError('Select a sample interval within SigMF captures sharing the same center frequency.')
    const windowSamples = Math.min(selected, windowLimit)
    const frame = spectralFrame(firstI.subarray(0, windowSamples), firstQ.subarray(0, windowSamples),
      info.sampleRateHz, recording.source.complex)
    const { fftSize, startHz, binSpacingHz, peakBin, amplitude, psd } = frame
    return {
      summary: {
        ...info, source: recording.source,
        range: { startSample: range.startSample, count: selected },
        stats: { min, max, peakToPeak: max - min, mean: sum / selected, rms: Math.sqrt(squares / selected) },
        windowSamples, fftSize, spectrumStartHz: startHz, binSpacingHz,
        peakHz: peakBin < 0 ? null : startHz + peakBin * binSpacingHz,
        peakAmplitude: peakBin < 0 ? null : amplitude[peakBin],
        peakPowerSpectralDensity: peakBin < 0 ? null : psd.reduce((maximum, value) => Math.max(maximum, value), 0),
        spectralPower: psd.reduce((total, value) => total + value, 0) * binSpacingHz,
        occupiedBandwidthHz: occupiedBandwidth(frame), centerFrequencyHz: frequency,
      },
      frame,
    }
  }
  return { add, finish }
}

/**
 * Collect bounded plot samples and short-time spectra across an already analyzed interval.
 * @param {object} summary - Analysis summary whose interval and sample rate select the frames.
 * @param {boolean} [captureIq] - Retain paired complex coordinates at the overview sample indices.
 * @returns {object} Sample consumer and plot data finalizer.
 */
export function createPlotData(summary, captureIq = false) {
  const { count, startSample } = summary.range
  const shortWindow = Math.max(4, 2 ** Math.floor(Math.log2(count / 4)))
  const windowSamples = Math.min(summary.windowSamples, shortWindow, 512)
  const offsets = Math.min(64, Math.ceil((count - windowSamples) / (windowSamples / 2)) + 1)
  const frames = Array.from({ length: offsets }, (_, index) => ({
    start: startSample + (offsets === 1 ? 0 : Math.round(index * (count - windowSamples) / (offsets - 1))),
    i: new Float64Array(windowSamples), q: new Float64Array(windowSamples),
  }))
  const points = Math.min(1024, count)
  const values = new Float64Array(points)
  const iq = captureIq && summary.source.complex ? [] : undefined
  let firstFrame = 0
  let point = 0
  return {
    add(index, _time, i, q) {
      if (index < startSample || index >= startSample + count) return
      if (point < points && index === startSample + Math.round(point * (count - 1) / (points - 1))) {
        values[point++] = q === undefined ? i : Math.hypot(i, q)
        iq?.push([i, q])
      }
      while (firstFrame < frames.length && index >= frames[firstFrame].start + windowSamples) firstFrame++
      for (let cursor = firstFrame; cursor < frames.length && frames[cursor].start <= index; cursor++) {
        const frame = frames[cursor]
        frame.i[index - frame.start] = i
        frame.q[index - frame.start] = q ?? 0
      }
    },
    finish() {
      const { sampleRateHz, source } = summary
      const spectra = frames.map(({ i, q }) => spectralFrame(i, q, sampleRateHz, source.complex))
      return {
        values, windowSamples, ...(iq === undefined ? {} : { iq }),
        starts: frames.map(frame => frame.start),
        startHz: spectra[0].startHz, binSpacingHz: spectra[0].binSpacingHz,
        psd: spectra.map(frame => Array.from(frame.psd)),
      }
    },
  }
}

const metrics = [
  ['peakHz', 'maxPeakShiftHz', value => value.peakHz],
  ['occupiedBandwidthHz', 'maxBandwidthDeltaHz', value => value.occupiedBandwidthHz],
  ['rms', 'maxRmsDelta', value => value.stats.rms],
]

/**
 * Compare reproducible metrics and evaluate configured absolute tolerances.
 * @param {object} baseline - Earlier analysis summary.
 * @param {object} candidate - Analysis summary to evaluate.
 * @param {object} thresholds - Optional maximum absolute deltas by metric.
 * @returns {object} Metric differences and a pass, fail or insufficient-data verdict.
 */
export function compareWaveforms(baseline, candidate, thresholds) {
  const sameRate = Math.abs(baseline.sampleRateHz - candidate.sampleRateHz) <= baseline.sampleRateHz * 1e-6
  const sameInterval = baseline.samples === candidate.samples && baseline.windowSamples === candidate.windowSamples
  const sameKind = baseline.source.complex === candidate.source.complex
  const sameCenter = baseline.centerFrequencyHz === candidate.centerFrequencyHz
  const sameUnit = baseline.source.unit !== null && baseline.source.unit === candidate.source.unit
  const checks = metrics.map(([metric, threshold, getValue]) => {
    const before = getValue(baseline)
    const after = getValue(candidate)
    const tolerance = thresholds[threshold] ?? null
    let reason = null
    if (!sameKind || !sameRate || !sameInterval) reason = 'Signal kind, sample rate or interval length differs.'
    else if (metric === 'rms' && !sameUnit) reason = 'Specify the same amplitude unit for both recordings.'
    else if (metric !== 'rms' && !sameCenter) reason = 'Center frequencies differ.'
    else if (before === null || after === null) reason = 'A recording has no detectable AC spectrum.'
    const delta = reason === null ? after - before : null
    const status = tolerance === null ? 'not_evaluated'
      : delta === null ? 'insufficient_data' : Math.abs(delta) <= tolerance ? 'pass' : 'fail'
    return { metric, baseline: before, candidate: after, delta, tolerance, status, reason }
  })
  const evaluated = checks.filter(check => check.tolerance !== null)
  const status = evaluated.some(check => check.status === 'fail') ? 'fail'
    : evaluated.length && evaluated.every(check => check.status === 'pass') ? 'pass' : 'insufficient_data'
  return { status, checks }
}
