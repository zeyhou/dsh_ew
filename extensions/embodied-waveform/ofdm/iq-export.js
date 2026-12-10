/** Publish a verified SigMF pair in the calling session's local workspace. */
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { FsError } from '@deepseek-ai/dsh-fs'
import { OfdmError } from './worker.js'

const dataName = 'waveform.sigmf-data'
const metaName = 'waveform.sigmf-meta'

async function digest(path, signal) {
  const hash = createHash('sha256')
  for await (const part of createReadStream(path, { signal })) hash.update(part)
  return hash.digest('hex')
}

/**
 * Resolve the authorized local workspace used for a new binary export.
 * @param {object} ctx - Host filesystem and session policy services.
 * @param {object} work - Local workspace and session.
 * @param {AbortSignal} signal - Cancels path resolution.
 * @returns {Promise<object>} The workspace target and policy.
 */
export async function iqExportWorkspace(ctx, work, signal) {
  const policy = ctx.sandboxPolicy.resolve({ session: work.session })
  const root = await ctx.fs.resolve(work.cwd, { cwd: work.cwd, signal })
  if (policy.mode === 'read-only' || (policy.mode === 'workspace-write'
    && !ctx.fs.contains(await ctx.fs.resolve(policy.workspaceRoot, { signal }), root))) {
    throw new FsError('The OFDM export needs a writable session workspace.', 'FS_SANDBOX_DENIED')
  }
  return { root, policy }
}

/**
 * Copy the checked binary data and publish the metadata last.
 * @param {object} ctx - Host filesystem and session policy services.
 * @param {object} work - Local workspace and session.
 * @param {string} stage - Private, fresh directory containing the worker output.
 * @param {object} data - Worker metadata and binary fingerprint.
 * @param {AbortSignal} signal - Cancels reads and metadata publication.
 * @returns {Promise<object>} Workspace-relative paths and capture information.
 */
export async function publishIq(ctx, work, stage, data, signal) {
  const source = join(stage, dataName)
  const info = await lstat(source)
  if (!info.isFile() || !Number.isSafeInteger(data.samples) || data.samples < 1 || info.size !== 8 * data.samples
    || !Number.isFinite(data.sampleRateHz) || data.sampleRateHz <= 0
    || data.metadata?.global?.['core:datatype'] !== 'cf32_le'
    || data.metadata.global['core:sample_rate'] !== data.sampleRateHz
    || await digest(source, signal) !== data.dataSha256) {
    throw new OfdmError('OFDM_IQ_INTEGRITY', 'The generated samples did not match their SigMF metadata.')
  }
  const { root, policy } = await iqExportWorkspace(ctx, work, signal)
  const directory = 'ofdm-iq-' + randomUUID()
  const cwd = work.cwd
  const resolvePath = path => ctx.fs.resolve(path, { cwd, signal })
  const target = await resolvePath(directory)
  if (!ctx.fs.contains(root, target)) throw new OfdmError('OFDM_IQ_PATH', 'The export directory resolved outside the workspace.')
  // The filesystem service writes UTF-8 text. The fixed-name binary file
  // uses native byte publication after resolving the same session policy.
  signal.throwIfAborted()
  const dataPath = directory + '/' + dataName
  const metaPath = directory + '/' + metaName
  try {
    await mkdir(ctx.fs.processPath(target))
    const binary = await resolvePath(dataPath)
    const metadata = await resolvePath(metaPath)
    if (!ctx.fs.contains(root, binary) || !ctx.fs.contains(root, metadata)
      || !ctx.fs.contains(target, binary) || !ctx.fs.contains(target, metadata)) {
      throw new OfdmError('OFDM_IQ_PATH', 'An export file resolved outside its workspace directory.')
    }
    signal.throwIfAborted()
    const destination = ctx.fs.processPath(binary)
    await copyFile(source, destination, constants.COPYFILE_EXCL)
    if (await digest(destination, signal) !== data.dataSha256) {
      throw new OfdmError('OFDM_IQ_INTEGRITY', 'The published I/Q samples did not match the generated file.')
    }
    await ctx.fs.writeText(metadata, JSON.stringify(data.metadata, null, 2) + '\n',
      { kind: 'createIfAbsent' }, signal, policy)
  } catch (error) {
    if (signal.aborted || error instanceof OfdmError || error instanceof FsError) throw error
    throw new OfdmError('OFDM_IQ_PUBLICATION_FAILED', 'The SigMF pair could not be published in ' + directory + '.', { cause: error })
  }
  return { dataPath, metaPath, datatype: 'cf32_le', samples: data.samples, sampleRateHz: data.sampleRateHz,
    dataSha256: data.dataSha256, config: data.config, informationBits: data.informationBits, seed: data.seed }
}
