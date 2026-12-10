/** Bounded, workspace-scoped reads for local waveform recordings. */
import { createHash } from 'node:crypto'
import { dirname, extname, isAbsolute, join } from 'node:path'

const chunkBytes = 256 * 1024
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu
const csvHeaders = new Map([
  ['time_s,value', { timed: true, complex: false }],
  ['i,q', { timed: false, complex: true }],
  ['time_s,i,q', { timed: true, complex: true }],
])
const sampleReaders = {
  f32: [4, 'getFloat32'], f64: [8, 'getFloat64'],
  i8: [1, 'getInt8'], i16: [2, 'getInt16'], i32: [4, 'getInt32'],
  u8: [1, 'getUint8'], u16: [2, 'getUint16'], u32: [4, 'getUint32'],
}

/** A recording or source option that needs correction before analysis. */
export class WaveformInputError extends Error {}

function requireInput(condition, message) {
  if (!condition) throw new WaveformInputError(message)
}

function validSample(value) {
  return Number.isFinite(value) && Math.abs(value) <= 1e100
}

function validRate(value) {
  return Number.isFinite(value) && value >= 1e-9 && value <= 1e12
}

function inferredFormat(path) {
  const extension = extname(path).toLowerCase()
  if (extension === '.csv') return 'csv'
  if (extension === '.sigmf-meta' || extension === '.sigmf-data') return 'sigmf'
  if (['.bin', '.raw', '.iq'].includes(extension)) return 'iq-f32'
  throw new WaveformInputError('Choose csv, iq-f32 or sigmf explicitly for this extension.')
}

/** Collect timing evidence without storing timestamps. @returns A timing accumulator. */
export function createTiming() {
  let samples = 0
  let startSeconds
  let endSeconds
  let minInterval = Infinity
  let maxInterval = 0
  return {
    add(time, where) {
      if (samples === 0) startSeconds = time
      else {
        requireInput(time > endSeconds, 'Timestamps must increase strictly (' + where + ').')
        const interval = time - endSeconds
        minInterval = Math.min(minInterval, interval)
        maxInterval = Math.max(maxInterval, interval)
      }
      endSeconds = time
      samples++
    },
    info(declaredRate) {
      requireInput(samples >= 4, 'Provide at least four samples in the requested interval.')
      const intervalSeconds = declaredRate === undefined ? (endSeconds - startSeconds) / (samples - 1) : 1 / declaredRate
      const sampleRateHz = declaredRate ?? 1 / intervalSeconds
      requireInput(validRate(sampleRateHz), 'The sample rate must be between 1e-9 and 1e12 Hz.')
      const uniform = declaredRate !== undefined || Math.max(intervalSeconds - minInterval, maxInterval - intervalSeconds) <= intervalSeconds * 1e-4
      return { samples, startSeconds, endSeconds, intervalSeconds, sampleRateHz, uniform }
    },
  }
}

async function lookup(fs, root, cwd, path, maxBytes, signal) {
  requireInput(path && !isAbsolute(path) && !/^[A-Za-z]:|^[\\/]|^~/u.test(path),
    'Use a relative path in the Session workspace.')
  const target = await fs.resolve(path, { cwd, signal })
  requireInput(fs.contains(root, target), 'The input must resolve inside the Session workspace.')
  const info = await fs.stat(target, signal)
  requireInput(info?.type === 'file' && Number.isSafeInteger(info.size), 'Choose a readable regular file with a known size: ' + path)
  requireInput(info.size <= maxBytes, path + ' exceeds the configured ' + maxBytes + '-byte input limit.')
  return { path, target, ...info }
}

async function assertFresh(fs, file, signal) {
  const current = await fs.stat(file.target, signal)
  requireInput(current?.version === file.version, 'The input changed during reading. Retry after the file is complete: ' + file.path)
}

/**
 * Read and fingerprint a completed JSON artifact inside the Session workspace.
 * @param {object} work - Resolved Session workspace.
 * @param {string} path - Workspace-relative artifact path.
 * @param {number} maxBytes - Maximum JSON size.
 * @param {AbortSignal} signal - Caller lifetime.
 * @returns {Promise<object>} Decoded JSON and source fingerprint.
 */
export async function readWaveformJson({ fs, root, cwd }, path, maxBytes, signal) {
  const file = await lookup(fs, root, cwd, path, maxBytes, signal)
  const bytes = await fs.readBytes(file.target, signal, maxBytes)
  await assertFresh(fs, file, signal)
  let data
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error
    throw new WaveformInputError('Choose a complete UTF-8 JSON visualization input.')
  }
  return { data, source: { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } }
}

function decode(decoder, bytes, options) {
  try {
    return decoder.decode(bytes, options)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    throw new WaveformInputError('Save the CSV or SigMF metadata as UTF-8 and retry.')
  }
}

async function readRecording(fs, file, signal, consume) {
  const hash = createHash('sha256')
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    signal?.throwIfAborted()
    const length = Math.min(chunkBytes, file.size - offset)
    const bytes = await fs.readByteRange(file.target, { offset, length }, signal)
    requireInput(bytes.length === length, 'The input ended before its expected length: ' + file.path)
    hash.update(bytes)
    consume(bytes)
  }
  await assertFresh(fs, file, signal)
  return { path: file.path, bytes: file.size, sha256: hash.digest('hex') }
}

async function sigmfOptions(fs, root, cwd, spec, signal) {
  const stem = spec.path.replace(/\.sigmf-(?:meta|data)$/iu, '')
  const metaPath = /\.sigmf-meta$/iu.test(spec.path) ? spec.path : stem + '.sigmf-meta'
  const metadata = await lookup(fs, root, cwd, metaPath, chunkBytes, signal)
  const bytes = await fs.readBytes(metadata.target, signal, chunkBytes)
  const text = decode(new TextDecoder('utf-8', { fatal: true }), bytes)
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new WaveformInputError('SigMF metadata must contain valid JSON: ' + metaPath)
  }
  const global = parsed?.global
  const captures = parsed?.captures ?? []
  requireInput(global && typeof global === 'object' && !Array.isArray(global), 'SigMF metadata needs a global object.')
  requireInput((global['core:num_channels'] ?? 1) === 1, 'Only single-channel SigMF datasets are supported.')
  requireInput(!global['core:metadata_only'] && (global['core:offset'] ?? 0) === 0 && (global['core:trailing_bytes'] ?? 0) === 0,
    'Use a SigMF recording with sample data and no global offset or trailing bytes.')
  const extensions = global['core:extensions'] ?? []
  requireInput(Array.isArray(extensions) && extensions.every(entry => entry?.optional === true),
    'The recording declares a required SigMF extension that this reader does not support.')
  const match = typeof global['core:datatype'] === 'string'
    && /^([rc])([fiu](?:8|16|32|64))(?:_(le|be))?$/u.exec(global['core:datatype'])
  const reader = match && sampleReaders[match[2]]
  requireInput(reader && (reader[0] === 1 || match[3]), 'Unsupported SigMF datatype. Specify a Core real or complex datatype with byte order for multi-byte samples.')
  requireInput(validRate(global['core:sample_rate']), 'Supply core:sample_rate in the SigMF metadata (in Hz).')
  requireInput(Array.isArray(captures) && captures.every((entry, index) => Number.isSafeInteger(entry?.['core:sample_start'])
    && entry['core:sample_start'] >= 0 && (index === 0 || entry['core:sample_start'] > captures[index - 1]['core:sample_start'])
    && (entry['core:header_bytes'] ?? 0) === 0
    && (entry['core:frequency'] === undefined || Number.isFinite(entry['core:frequency']))),
  'SigMF capture segments need increasing sample indices, finite frequencies and no per-capture headers.')
  const customData = global['core:dataset']
  const fromData = /\.sigmf-data$/iu.test(spec.path)
  requireInput(customData === undefined || (typeof customData === 'string' && /^[^\\/:~]+$/u.test(customData)
    && customData !== '.' && customData !== '..'), 'The SigMF data filename must be relative to its metadata directory.')
  const dataPath = customData === undefined ? (fromData ? spec.path : stem + '.sigmf-data') : join(dirname(metaPath), customData)
  requireInput(!fromData || customData === undefined || join(spec.path) === dataPath,
    'The selected SigMF data file does not match core:dataset.')
  await assertFresh(fs, metadata, signal)
  return {
    dataPath, reader, complex: match[1] === 'c', littleEndian: match[3] !== 'be',
    datatype: global['core:datatype'], sampleRateHz: global['core:sample_rate'], captures, metadata,
    metadataFile: { path: metaPath, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
  }
}

function csvReader(timing, visit, requestedRate) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let line = 0
  let index = 0
  let mode
  let trailingBlank = false

  function row(text) {
    line++
    if (!text.trim()) {
      if (mode) trailingBlank = true
      return
    }
    const fields = text.trim().split(',').map(field => field.trim())
    if (!mode) {
      mode = csvHeaders.get(fields.join(',').toLowerCase())
      requireInput(mode, 'Use the CSV header time_s,value, I,Q or time_s,I,Q.')
      requireInput(mode.timed ? requestedRate === undefined : validRate(requestedRate),
        mode.timed ? 'Omit sampleRateHz for a CSV with time_s.' : 'I,Q CSV without time_s requires sampleRateHz.')
      return
    }
    requireInput(!trailingBlank, 'Unexpected empty CSV record before line ' + line + '.')
    const count = Number(mode.timed) + (mode.complex ? 2 : 1)
    requireInput(fields.length === count && fields.every(field => decimal.test(field) && validSample(Number(field))),
      'CSV line ' + line + ' requires exactly ' + count + ' finite decimal fields.')
    const sample = Number(mode.timed)
    const time = mode.timed ? Number(fields[0]) : index / requestedRate
    timing.add(time, 'CSV line ' + line)
    visit(index++, time, Number(fields[sample]), mode.complex ? Number(fields[sample + 1]) : undefined)
  }

  function push(text) {
    const rows = (pending + text).split('\n')
    pending = rows.pop()
    requireInput(pending.length <= 8192, 'A CSV line exceeds 8192 characters.')
    for (const text of rows) {
      requireInput(text.length <= 8192, 'A CSV line exceeds 8192 characters.')
      row(text)
    }
  }

  return {
    consume(bytes) { push(decode(decoder, bytes, { stream: true })) },
    finish() {
      push(decode(decoder))
      if (pending) row(pending)
      requireInput(mode, 'The CSV is empty.')
      return { complex: mode.complex, datatype: 'decimal', declaredRate: mode.timed ? undefined : requestedRate }
    },
  }
}

function binaryReader(options, file, timing, visit) {
  const [width, method] = options.reader
  const stride = width * (options.complex ? 2 : 1)
  requireInput(file.size % stride === 0, 'The binary file ends with an incomplete sample.')
  requireInput(!options.captures?.some(entry => entry['core:sample_start'] >= file.size / stride),
    'A SigMF capture segment starts outside the dataset.')
  let index = 0
  return bytes => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let offset = 0; offset < view.byteLength; offset += stride) {
      const i = view[method](offset, options.littleEndian)
      const q = options.complex ? view[method](offset + width, options.littleEndian) : undefined
      requireInput(validSample(i) && (q === undefined || validSample(q)), 'Invalid binary sample at index ' + index + '.')
      const time = index / options.sampleRateHz
      timing.add(time, 'sample ' + index)
      visit(index++, time, i, q)
    }
  }
}

/**
 * Scan one recording with bounded reads, validating and hashing the exact bytes consumed.
 * @param {object} workspace - DSH filesystem, workspace root and working directory.
 * @param {object} spec - Source path, format and explicit raw-sample interpretation.
 * @param {number} maxBytes - Inclusive byte limit for the data file.
 * @param {AbortSignal | undefined} signal - Read cancellation.
 * @param {Function} visit - Receives sample index, time, I/value and optional Q.
 * @returns {Promise<object>} Recording metadata and byte-level fingerprints.
 */
export async function scanWaveform({ fs, root, cwd }, spec, maxBytes, signal, visit = () => {}) {
  const format = spec.format && spec.format !== 'auto' ? spec.format : inferredFormat(spec.path)
  const timing = createTiming()
  let data
  let kind
  let captures = []
  let metadata
  if (format === 'csv') {
    requireInput(spec.byteOrder === undefined, 'Omit byteOrder for CSV.')
    const file = await lookup(fs, root, cwd, spec.path, maxBytes, signal)
    const reader = csvReader(timing, visit, spec.sampleRateHz)
    data = await readRecording(fs, file, signal, reader.consume)
    kind = reader.finish()
  } else {
    requireInput(format === 'sigmf' || format === 'iq-f32', 'Choose csv, iq-f32 or sigmf.')
    let options
    if (format === 'sigmf') {
      requireInput(spec.sampleRateHz === undefined && spec.byteOrder === undefined, 'SigMF takes sampling rate and byte order from its metadata.')
      options = await sigmfOptions(fs, root, cwd, spec, signal)
    } else {
      requireInput(validRate(spec.sampleRateHz) && ['little', 'big'].includes(spec.byteOrder),
        'Raw interleaved float32 I/Q requires sampleRateHz and byteOrder.')
      options = { dataPath: spec.path, reader: sampleReaders.f32, complex: true, littleEndian: spec.byteOrder === 'little',
        datatype: spec.byteOrder === 'little' ? 'cf32_le' : 'cf32_be', sampleRateHz: spec.sampleRateHz }
    }
    const file = await lookup(fs, root, cwd, options.dataPath, maxBytes, signal)
    data = await readRecording(fs, file, signal, binaryReader(options, file, timing, visit))
    if (options.metadata) await assertFresh(fs, options.metadata, signal)
    kind = { complex: options.complex, datatype: options.datatype, declaredRate: options.sampleRateHz }
    captures = options.captures ?? []
    metadata = options.metadataFile
  }
  const { complex, datatype, declaredRate } = kind
  const source = { format, datatype, complex, unit: spec.unit?.trim() || null, data, metadata: metadata ?? null }
  return { info: timing.info(declaredRate), source, captures, declaredRate }
}

/**
 * Find the center frequency applying throughout a sample range.
 * @param {object[]} captures - Ordered SigMF capture definitions.
 * @param {number} start - First sample in the requested range.
 * @param {number} end - Exclusive end of the requested range.
 * @returns {{ frequency: number | null, mixed: boolean }} Frequency and consistency.
 */
export function captureFrequency(captures, start, end) {
  const frequencies = new Set()
  if (!captures.length || start < captures[0]['core:sample_start']) frequencies.add(null)
  for (const [index, capture] of captures.entries()) {
    const next = captures[index + 1]?.['core:sample_start'] ?? Infinity
    if (capture['core:sample_start'] < end && next > start) frequencies.add(capture['core:frequency'] ?? null)
  }
  return { frequency: frequencies.size === 1 ? frequencies.values().next().value : null, mixed: frequencies.size > 1 }
}
