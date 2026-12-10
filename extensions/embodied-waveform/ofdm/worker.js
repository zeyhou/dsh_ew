/** Own the local OFDM subprocess and its bounded process messages. */
import { fileURLToPath } from 'node:url'
import { HarnessError } from '@deepseek-ai/dsh-error'

const script = fileURLToPath(new URL('runtime/worker.py', import.meta.url))
const outputLimit = 512 * 1024

/** Machine-readable failures from the OFDM process or its host adapter. */
export class OfdmError extends HarnessError {
  constructor(code, message, options) {
    super(message, code, options)
  }
}

async function launch(subprocess, argv, cwd, signal, request, onProgress) {
  const child = subprocess.spawn({
    argv, cwd, signal, graceMs: 5000,
    stdio: { stdin: request ? 'pipe' : 'ignore', stdout: 'pipe', stderr: { maxBytes: 8192 } },
    env: { OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1' },
  })
  const done = child.done.then(value => ({ value }), error => ({ error }))
  const stdin = child.stdin
  const pause = () => { if (stdin && !stdin.destroyed && !stdin.writableEnded) stdin.end('pause\n') }
  const pauseSignal = request?.cancel
  let inputFailure
  stdin?.on('error', error => { inputFailure = error })
  if (request) {
    stdin.write(JSON.stringify(request.message) + '\n', 'utf8')
    if (pauseSignal?.aborted) pause()
    else pauseSignal?.addEventListener('abort', pause, { once: true })
    if (!pauseSignal) stdin.end()
  }
  let pending = ''
  let result
  let failure
  try {
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      pending += chunk
      if (pending.length > outputLimit) throw new OfdmError('OFDM_WORKER_OUTPUT_LIMIT', 'The OFDM process exceeded its output limit.')
      if (!request) continue
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const line of lines) {
        const message = JSON.parse(line)
        if (message?.protocol !== 1) throw new OfdmError('OFDM_WORKER_PROTOCOL', 'The OFDM process returned an incompatible message.')
        if (message.event === 'progress' && typeof message.value?.phase === 'string') onProgress?.(message.value)
        else if (message.event === 'result' && message.value && !result && !failure) result = message.value
        else if (message.event === 'error' && typeof message.code === 'string' && typeof message.message === 'string' && !failure && !result) {
          const code = /^single_carrier_[a-z_]+$/u.test(message.code) ? message.code.toUpperCase()
            : /^[a-z_]+$/u.test(message.code) ? 'OFDM_' + message.code.toUpperCase() : 'OFDM_WORKER_FAILED'
          failure = new OfdmError(code, message.message)
        } else throw new OfdmError('OFDM_WORKER_PROTOCOL', 'The OFDM process returned an unexpected message.')
      }
    }
    const outcome = await done
    if (outcome.error) throw outcome.error
    if (signal?.aborted) throw signal.reason
    if (failure) throw failure
    if (outcome.value.exitCode !== 0 || (request && (!result || pending.trim()))) {
      throw new OfdmError('OFDM_WORKER_EXIT', 'The OFDM process ended before returning a complete result. Check the configured Python environment.', { cause: inputFailure })
    }
    return request ? result : pending.trim()
  } catch (error) {
    child.terminate()
    await done
    if (error instanceof OfdmError || signal?.aborted) throw error
    throw new OfdmError('OFDM_WORKER_FAILED', 'The OFDM process could not complete the request. Check the configured Python environment.', { cause: error })
  } finally {
    pauseSignal?.removeEventListener('abort', pause)
    stdin?.destroy()
    await child.waitForExit()
  }
}

/**
 * Send one operation to the configured Python interpreter. A run's cancel signal requests a checkpoint.
 * @param {object} subprocess - Harness subprocess service.
 * @param {object} config - Python command, optional WSL distribution and backend.
 * @param {object} options - Host paths, request, and process lifetime controls.
 * @returns {Promise<object>} The complete typed process message payload.
 */
export async function callWorker(subprocess, config, options) {
  const { cwd, directory, action, signal, cancel, progress, exportRequest, singleCarrierRequest } = options
  signal?.throwIfAborted()
  let argv
  let engineDirectory = directory
  let outputDirectory = exportRequest?.outputDirectory
  if (config.wslDistribution) {
    if (process.platform !== 'win32') throw new OfdmError('OFDM_WSL_PLATFORM', 'Select a local Python interpreter on this host.')
    const wsl = await subprocess.resolveExecutable('wsl.exe')
    const enter = [wsl, '--distribution', config.wslDistribution, '--exec']
    const translate = async path => {
      const result = await launch(subprocess, [...enter, 'wslpath', '-a', '-u', path.replaceAll('\\', '/')], cwd, signal)
      if (!result.startsWith('/') || /[\r\n\0]/u.test(result)) {
        throw new OfdmError('OFDM_WSL_PATH', 'WSL could not map the local OFDM directory.')
      }
      return result
    }
    const worker = await translate(script)
    if (directory) engineDirectory = await translate(directory)
    if (outputDirectory) outputDirectory = await translate(outputDirectory)
    argv = [...enter, 'env', 'OPENBLAS_NUM_THREADS=1', 'OMP_NUM_THREADS=1', 'MKL_NUM_THREADS=1',
      config.pythonCommand, '-I', '-B', worker]
  } else {
    const python = await subprocess.resolveExecutable(config.pythonCommand)
    argv = [python, '-I', '-B', script]
  }
  return launch(subprocess, argv, cwd, signal, {
    message: { action, directory: engineDirectory ?? null, engine: config.engine,
      ...(exportRequest && { ...exportRequest, outputDirectory }), ...singleCarrierRequest }, cancel,
  }, progress)
}
