/** Native single-carrier catalog, Companion conversion and local simulation tools. */
import { randomUUID } from 'node:crypto'
import { FsError } from '@deepseek-ai/dsh-fs'
import { ToolArgsError, ToolContextUnavailableError, defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { callWorker } from '../ofdm/worker.js'
import { constellationPlot, spectrumPlot } from './plots.js'

/** Cordis plugin identity. */
export const name = 'embodied-waveform-single-carrier'
/** Session and subprocess services used by the tools. */
export const inject = ['tools', 'fs', 'sandboxPolicy', 'subprocess']
/** Host-selected software runtime. */
export const Config = z.object({
  pythonCommand: z.string().required(),
  wslDistribution: z.string().default(''),
  engine: z.union(['numpy', 'gnuradio']).default('numpy'),
  commandTimeoutMs: z.number().min(1000).max(300000).default(90000),
})

const string = { type: 'string' }
const integer = { type: 'integer' }
const number = { type: 'number' }
const strings = { type: 'array', items: string }
const object = properties => ({ type: 'object', properties, additionalProperties: false })
const grcPath = { ...string, description: 'A supported .grc file relative to the current workspace.' }
const spec = {
  ...object({
    structure_id: string, modulation: string, tx_chain: strings, rx_chain: strings,
    pulse_shape: object({ type: string, sps: integer, rolloff: number }),
    sync: object({ timing: { ...string, enum: ['gardner'] }, loop_bw: number }), coding: { type: 'null' },
  }),
  description: 'Optional graph specification. Supply both chains together, or omit them for the selected modulation’s default.',
}
const output = { schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }

/**
 * Register a catalog, supported Companion import/export and single-carrier measurement tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Scoped Tool context.
 * @param {object} config - Host execution settings.
 */
export function apply(ctx, config) {
  const add = tool => ctx.effect(() => ctx.tools.register(defineTool({ output, timeoutMs: config.commandTimeoutMs, ...tool })))

  async function workspace(exec) {
    const session = exec.agent?.session
    const cwd = session?.header.cwd
    if (cwd === undefined) throw new ToolContextUnavailableError('Open a local workspace before using the single-carrier lab.')
    const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(config.commandTimeoutMs)])
    return { session, cwd, signal, root: await ctx.fs.resolve(cwd, { cwd, signal }) }
  }

  const call = (action, work, request = {}) => callWorker(ctx.subprocess, config, {
    action, cwd: ctx.fs.processPath(work.root), signal: work.signal, singleCarrierRequest: request,
  })

  async function readGrc(work, path) {
    if (!/\.grc$/iu.test(path)) throw new ToolArgsError(['Choose a .grc file in the current workspace.'])
    const target = await ctx.fs.resolve(path, { cwd: work.cwd, signal: work.signal })
    if (!ctx.fs.contains(work.root, target)) throw new ToolArgsError(['Choose a .grc file inside the current workspace.'])
    const bytes = await ctx.fs.readBytes(target, work.signal, 128 * 1024)
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      throw new ToolArgsError(['Choose a UTF-8 GNU Radio Companion YAML file.'])
    }
  }

  async function publish(work, entries) {
    const directory = 'single-carrier-results/' + randomUUID()
    const options = { cwd: work.cwd, signal: work.signal }
    const policy = ctx.sandboxPolicy.resolve({ session: work.session })
    if (policy.mode === 'read-only' || (policy.mode === 'workspace-write'
      && !ctx.fs.contains(await ctx.fs.resolve(policy.workspaceRoot, options), work.root))) {
      throw new FsError('The single-carrier lab needs a writable session workspace.', 'FS_SANDBOX_DENIED')
    }
    const parent = await ctx.fs.resolve(directory, options)
    if (!ctx.fs.contains(work.root, parent)) throw new ToolArgsError(['The output directory is outside the workspace.'])
    const files = []
    for (const [basename, content] of entries) {
      const path = directory + '/' + basename
      const target = await ctx.fs.resolve(path, options)
      if (!ctx.fs.contains(parent, target)) throw new ToolArgsError(['An output file resolved outside its result directory.'])
      await ctx.fs.writeText(target, content, { kind: 'createIfAbsent' }, work.signal, policy)
      files.push(path)
    }
    return files
  }

  add({ name: 'single_carrier_catalog', description: 'List the supported single-carrier DSP modules or describe one module.',
    parameters: { name: { ...string, description: 'Exact DSP module name. Omit to list the catalog.' } },
    async execute(args, exec) { return call('single_carrier_catalog', await workspace(exec), args) },
  })

  add({ name: 'single_carrier_import_grc', description: 'Read a supported GNU Radio Companion flowgraph into a single-carrier spec.',
    parameters: { path: { ...grcPath, required: true } },
    async execute({ path }, exec) {
      const work = await workspace(exec)
      return { path, ...await call('single_carrier_import_grc', work, { grc: await readGrc(work, path) }) }
    },
  })

  add({ name: 'single_carrier_export_grc', description: 'Write a supported headless GNU Radio Companion flowgraph with a finite demo payload.',
    parameters: { spec },
    async execute(args, exec) {
      const work = await workspace(exec)
      const result = await call('single_carrier_export_grc', work, args)
      const [path] = await publish(work, [['flowgraph.grc', result.grc]])
      return { path, spec: result.spec }
    },
  })

  add({ name: 'single_carrier_simulate', description: 'Simulate a local single-carrier link and write constellation and spectrum plots with diagnostics.',
    parameters: {
      spec, grcPath, bits: { ...integer, description: 'Information-bit budget from 256 to 65,536. Defaults to 4,096.' },
      esN0Db: { ...number, description: 'Simulated energy per symbol over noise density, −12 to +50 dB. Defaults to 14 dB.' },
      seed: { ...integer, description: 'Non-negative 31-bit seed. Defaults to 1.' },
    },
    async execute(args, exec) {
      if (args.spec !== undefined && args.grcPath !== undefined) throw new ToolArgsError(['Choose either a spec or a Companion file.'])
      const work = await workspace(exec)
      const { grcPath: path, ...request } = args
      const grc = path === undefined ? undefined : await readGrc(work, path)
      const result = await call('single_carrier_simulate', work, { ...request, grc })
      const { constellation, spectrum: { curve, ...spectrum }, ...summary } = result
      const files = await publish(work, [
        ['constellation.svg', constellationPlot(constellation)],
        ['spectrum.svg', spectrumPlot(curve)],
        ['diagnostics.json', JSON.stringify({ ...summary, spectrum: { ...spectrum, curve }, constellation }, null, 2) + '\n'],
      ])
      return { ...summary, spectrum, files }
    },
  })
}
