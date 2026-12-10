/** Register workspace-scoped tools for the local OFDM experiment worker. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { FsError } from '@deepseek-ai/dsh-fs'
import { ToolArgsError, ToolContextUnavailableError, defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { iqExportWorkspace, publishIq } from './iq-export.js'
import { callWorker, OfdmError } from './worker.js'

/** Cordis plugin identity. */
export const name = 'embodied-waveform-ofdm'
/** Host services used by OFDM tools. */
export const inject = ['tools', 'fs', 'sandboxPolicy', 'jobs', 'subprocess']
/** Deployment settings for the Python simulation runtime. */
export const Config = z.object({
  stateDir: z.string().required(),
  pythonCommand: z.string().required(),
  wslDistribution: z.string().default(''),
  engine: z.union(['numpy', 'gnuradio', 'sionna2', 'sionna2-cuda']).default('numpy'),
  commandTimeoutMs: z.number().min(1000).max(300000).default(90000),
  pauseTimeoutMs: z.number().min(1000).max(600000).default(180000),
})

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const digestPattern = /^[a-f0-9]{64}$/u
const text = { type: 'string', required: true }
const integer = { type: 'integer' }
const experiment = { experimentId: { ...text, description: 'ID returned by ofdm_start in the current workspace.' } }
const object = (properties, additionalProperties = false) => ({ type: 'object', properties, additionalProperties })
const output = { schema: object({}, true), render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }
const axis = type => ({ type: 'array', items: { type }, required: true })
const trialSpace = object({ modulation: axis('string'), code_rate: axis('string'), tx_power_db: axis('number'),
  pilot_pattern: axis('string'), cp_samples: axis('integer') })
const signalConfig = object({ modulation: text, code_rate: text, tx_power_db: { type: 'number', required: true },
  pilot_pattern: text, cp_samples: { ...integer, required: true } })

function sha256(value) { return createHash('sha256').update(value).digest('hex') }

function contains(parent, child) {
  const path = relative(parent, child)
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path))
}

function resolveArguments(args, capabilities) {
  if (!args.goal.trim() || args.goal.length > 4096 || args.goal.includes('\0')) {
    throw new ToolArgsError(['Provide the original experiment request in 1–4096 characters.'])
  }
  const { kind, ber_limit, power_cap_db } = args.objective
  if ((kind === 'min_ber' && power_cap_db === undefined) || (kind !== 'min_ber' && ber_limit === undefined)) {
    throw new ToolArgsError(['Minimum BER requires a power cap. The other objectives require a BER limit.'])
  }
  if (ber_limit !== undefined && !(ber_limit > 0 && ber_limit < 1)) {
    throw new ToolArgsError(['Use a BER ratio strictly between 0 and 1.'])
  }
  if (power_cap_db !== undefined && !(power_cap_db >= -6 && power_cap_db <= 6)) {
    throw new ToolArgsError(['Use a relative power cap between −6 and +6 dB.'])
  }
  const screenBits = args.screenBits ?? 12000
  const confirmationBits = args.confirmationBits ?? 60000
  const repeats = args.repeats ?? 3
  if (screenBits < 100 || confirmationBits <= screenBits || confirmationBits > 1000000 || repeats < 3 || repeats > 5) {
    throw new ToolArgsError(['Use 100–1,000,000 information bits, a larger confirmation budget, and 3–5 repetitions.'])
  }
  if (args.space && Object.entries(capabilities.axes).some(([name, values]) => {
    const selected = args.space[name]
    return selected.length === 0 || new Set(selected).size !== selected.length || selected.some(value => !values.includes(value))
  })) {
    throw new ToolArgsError(['Restrict each candidate axis to values returned by ofdm_capabilities.'])
  }
  return { goal: args.goal, objective: args.objective, screenBits, confirmationBits,
    repeats, pageSize: 16, ...(args.space ? { space: args.space } : {}), engine: capabilities.engine }
}

/**
 * Mount the OFDM tools in the active agent preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Scoped Host context.
 * @param {object} config - Operator-selected Python runner and state directory.
 */
export function apply(ctx, config) {
  if (!isAbsolute(config.stateDir)) throw new Error('Resolve the OFDM state directory to an absolute path.')
  const running = new Map()
  const add = definition => ctx.effect(() => ctx.tools.register(defineTool({ output, ...definition })))

  async function workspace(exec) {
    const session = exec.agent?.session
    const cwd = session?.header.cwd
    if (!cwd) throw new ToolContextUnavailableError('Open a local workspace before running an OFDM experiment.')
    const path = await realpath(cwd)
    return { cwd: path, session, key: sha256(process.platform === 'win32' ? path.toLowerCase() : path) }
  }

  async function stateRoot(work, create = false) {
    if (contains(work.cwd, config.stateDir)) {
      throw new OfdmError('OFDM_STATE_IN_WORKSPACE', 'Select a workspace outside the private OFDM state directory.')
    }
    if (create) await mkdir(config.stateDir, { recursive: true })
    const base = await realpath(config.stateDir)
    if (contains(work.cwd, base)) {
      throw new OfdmError('OFDM_STATE_IN_WORKSPACE', 'Select a workspace outside the private OFDM state directory.')
    }
    return join(base, work.key)
  }

  async function existing(work, id) {
    if (!idPattern.test(id)) throw new ToolArgsError(['Supply an OFDM experiment ID returned by ofdm_start.'])
    try {
      const directory = join(await stateRoot(work), id)
      if (await realpath(directory) !== directory) throw new OfdmError('OFDM_STATE_PATH', 'The experiment state directory was redirected.')
      return { directory, input: JSON.parse(await readFile(join(directory, 'request.json'), 'utf8')) }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      throw new OfdmError('OFDM_EXPERIMENT_NOT_FOUND', 'This OFDM experiment does not exist in the current workspace.')
    }
  }

  const call = (action, work, signal, fields = {}) =>
    callWorker(ctx.subprocess, config, { action, cwd: work.cwd, signal, ...fields })
  const commandSignal = exec => AbortSignal.any([exec.signal, AbortSignal.timeout(config.commandTimeoutMs)])

  function startJob(exec, work, id, directory, input) {
    if (running.has(directory)) throw new OfdmError('OFDM_EXPERIMENT_BUSY', 'Follow the active OFDM job before resuming this experiment.')
    const jobId = ctx.jobs.start({
      kind: 'ofdm', label: 'OFDM ' + input.objective.kind,
      owner: exec.agent.id, toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      run(job) {
        const cancel = new AbortController()
        const stop = new AbortController()
        let deadline
        const done = call('run', work, stop.signal, { directory, cancel: cancel.signal,
          progress: value => job.updateProgress(value.phase + ' · ' + value.screened + ' screened'),
        }).then(value => value.phase === 'paused'
          ? { status: 'killed', detail: 'Experiment ' + id + ' checkpointed. Use ofdm_resume to continue.' }
          : { status: 'completed', result: JSON.stringify({ experimentId: id, ...value }) })
          .catch(error => ({ status: 'failed', detail: (error.code ?? 'OFDM_JOB_FAILED') + ': ' + error.message + '. Experiment ' + id + '.' }))
          .finally(() => { clearTimeout(deadline); running.delete(directory) })
        return { done, cancel() {
          if (cancel.signal.aborted) return
          cancel.abort()
          deadline = setTimeout(() => stop.abort(new OfdmError('OFDM_PAUSE_TIMEOUT',
            'The worker did not confirm a pause. Inspect the last saved checkpoint before resuming.')), config.pauseTimeoutMs)
          deadline.unref()
        } }
      },
    })
    running.set(directory, jobId)
    return { experimentId: id, jobId, engine: input.engine }
  }

  add({ name: 'ofdm_capabilities', description: 'Check the local OFDM simulation backend and list its five candidate axes.',
    parameters: {}, timeoutMs: config.commandTimeoutMs,
    async execute(_args, exec) { return call('probe', await workspace(exec), commandSignal(exec)) },
  })

  add({ name: 'ofdm_start', description: 'Start a background OFDM experiment that screens candidates and independently confirms its result.',
    parameters: { goal: { ...text, description: 'The original user request, with its units and thresholds intact.' },
      objective: { ...object({
        kind: { type: 'string', enum: ['max_efficiency', 'min_ber', 'min_power'], required: true },
        ber_limit: { type: 'number', description: 'Strict BER ratio between 0 and 1 for max_efficiency and min_power. For example, 0.01% is 0.0001.' },
        power_cap_db: { type: 'number', description: 'Relative to P0, −6 to +6 dB. Required for min_ber.' },
      }), required: true },
      space: { ...trialSpace, description: 'A limited five-axis space when explicitly requested. Omit for all 900 candidates.' },
      screenBits: integer, confirmationBits: integer, repeats: integer,
    }, timeoutMs: config.commandTimeoutMs,
    async execute(args, exec) {
      const work = await workspace(exec)
      const capabilities = await call('probe', work, commandSignal(exec))
      const input = resolveArguments(args, capabilities)
      const id = randomUUID()
      const root = await stateRoot(work, true)
      await mkdir(root, { recursive: true })
      if (await realpath(root) !== root) throw new OfdmError('OFDM_STATE_PATH', 'The workspace state directory was redirected.')
      const directory = join(root, id)
      await mkdir(directory)
      await writeFile(join(directory, 'request.json'), JSON.stringify(input) + '\n', { flag: 'wx' })
      return startJob(exec, work, id, directory, input)
    },
  })

  add({ name: 'ofdm_status', description: 'Read an OFDM experiment’s last saved checkpoint and its live job ID when available.',
    parameters: experiment,
    async execute({ experimentId }, exec) {
      const { directory, input } = await existing(await workspace(exec), experimentId)
      let status
      try { status = JSON.parse(await readFile(join(directory, 'progress.json'), 'utf8')) }
      catch (error) {
        if (error.code !== 'ENOENT') throw error
        status = { phase: 'pending', engine: input.engine, objective: input.objective }
      }
      return { experimentId, jobId: running.get(directory) ?? null, ...status }
    },
  })

  add({ name: 'ofdm_resume', description: 'Resume an OFDM experiment from its saved measurements using the original runtime and budgets.',
    parameters: experiment,
    async execute({ experimentId }, exec) {
      const work = await workspace(exec)
      const { directory, input } = await existing(work, experimentId)
      return startJob(exec, work, experimentId, directory, input)
    },
  })

  add({ name: 'ofdm_report', description: 'Verify a completed OFDM experiment and write its report and evidence to the workspace.',
    parameters: experiment, timeoutMs: config.commandTimeoutMs,
    async execute({ experimentId }, exec) {
      const work = await workspace(exec)
      const { directory } = await existing(work, experimentId)
      const data = await call('report', work, commandSignal(exec), { directory })
      if (!digestPattern.test(data.deliveryId) || typeof data.markdown !== 'string'
        || sha256(data.markdown) !== data.contentSha256 || data.evidence?.delivery_id !== data.deliveryId) {
        throw new OfdmError('OFDM_REPORT_INTEGRITY', 'The report did not match its verified OFDM delivery metadata.')
      }
      const cwd = work.cwd
      const root = await ctx.fs.resolve(cwd, { cwd, signal: exec.signal })
      const policy = ctx.sandboxPolicy.resolve({ session: work.session })
      const stem = 'ofdm-reports/' + experimentId + '/' + data.deliveryId
      const files = []
      for (const [suffix, content] of [['.md', data.markdown], ['.json', JSON.stringify(data.evidence, null, 2) + '\n']]) {
        const path = stem + suffix
        const target = await ctx.fs.resolve(path, { cwd, signal: exec.signal })
        if (!ctx.fs.contains(root, target)) throw new OfdmError('OFDM_REPORT_PATH', 'The report path is outside the workspace.')
        try { await ctx.fs.writeText(target, content, { kind: 'createIfAbsent' }, exec.signal, policy) }
        catch (error) {
          if (!(error instanceof FsError) || !['FS_ALREADY_EXISTS', 'FS_NOT_OBSERVED'].includes(error.code)) throw error
          if (await ctx.fs.readText(target, exec.signal) !== content) {
            throw new OfdmError('OFDM_REPORT_EXISTS', 'A report at the delivery path has changed. Preserve it for inspection.')
          }
        }
        files.push(path)
      }
      return { experimentId, deliveryId: data.deliveryId, contentSha256: data.contentSha256, files }
    },
  })

  add({ name: 'ofdm_export_iq',
    description: 'Generate reference OFDM transmit baseband and export a SigMF file pair from a confirmed or explicit configuration.',
    parameters: {
      experimentId: { type: 'string', description: 'Use the confirmed configuration from this completed experiment, or supply config.' },
      config: { ...signalConfig, description: 'Explicit OFDM settings from the supported axes. Omit when supplying experimentId.' },
      informationBits: { ...integer, description: 'Number of information bits, 1 to 1,000,000. Defaults to 12,000.' },
      seed: { ...integer, description: 'Unsigned 32-bit seed for the generated payload. Defaults to 101.' },
    }, timeoutMs: config.commandTimeoutMs,
    async execute(args, exec) {
      if ((args.experimentId === undefined) === (args.config === undefined)) {
        throw new ToolArgsError(['Supply exactly one of experimentId and config.'])
      }
      const informationBits = args.informationBits ?? 12000
      const seed = args.seed ?? 101
      if (informationBits < 1 || informationBits > 1000000 || seed < 0 || seed > 0xffffffff) {
        throw new ToolArgsError(['Use 1–1,000,000 information bits and an unsigned 32-bit seed.'])
      }
      const work = await workspace(exec)
      const signal = commandSignal(exec)
      await iqExportWorkspace(ctx, work, signal)
      const directory = args.experimentId === undefined ? null : (await existing(work, args.experimentId)).directory
      const root = await stateRoot(work, true)
      await mkdir(root, { recursive: true })
      if (await realpath(root) !== root) throw new OfdmError('OFDM_STATE_PATH', 'The workspace state directory was redirected.')
      const stage = await mkdtemp(join(root, 'export-'))
      try {
        const config = args.config === undefined ? undefined : { ...args.config, protocol: 'ofdm-five-v3' }
        const result = await call('export_iq', work, signal, {
          directory, exportRequest: { outputDirectory: stage, config, informationBits, seed },
        })
        return await publishIq(ctx, work, stage, result, signal)
      } finally {
        await rm(stage, { recursive: true, force: true, maxRetries: 2 })
      }
    },
  })
}
