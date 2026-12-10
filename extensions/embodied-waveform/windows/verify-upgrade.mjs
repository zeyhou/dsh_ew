import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  payload: { type: 'string' }, previous: { type: 'string' }, nsis: { type: 'string' },
  'verify-iq': { type: 'boolean' },
} })
if (!values.payload || !values.previous || !values.nsis) {
  throw new Error('Supply --payload <current payload> --previous <previous payload> --nsis <NSIS root>.')
}
const payload = resolve(values.payload)
const previousPayload = resolve(values.previous)
const scratch = mkdtempSync(join(resolve('.cache'), 'ew-qualification-'))
const compiler = join(resolve(values.nsis), 'Bin/makensis.exe')
function releaseOf(directory) {
  const release = JSON.parse(readFileSync(join(directory, 'release.json'), 'utf8'))
  assert.match(release.version, /^\d+\.\d+\.\d+$/)
  return release
}
const current = releaseOf(payload)
const previous = releaseOf(previousPayload)
const id = randomUUID().slice(0, 8)
const product = 'EmbodiedWaveform-QA-' + id
const appId = 'com.embodiedwaveform.qa.q' + id
const install = join(scratch, 'install')
const data = join(scratch, 'data')
const backup = join(scratch, 'old-data.zip')
const sessionFile = join(data, 'home', 'sessions', 'qualification.jsonl')
const registryKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + appId
const ps = 'powershell.exe'

function run(command, args, { expected = 0, env = process.env, verbatim = false, timeout = 180000 } = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', env, windowsVerbatimArguments: verbatim,
    timeout, maxBuffer: 4 * 1024 * 1024 })
  if (result.error) throw result.error
  assert.equal(result.status, expected, [command, result.stderr, result.stdout].join('\n'))
  return result.stdout
}

function makeInstaller(fixture, release) {
  const { version } = release
  const target = join(scratch, version + '.exe')
  const archive = join(scratch, version + '.tar.gz')
  const metadata = join(scratch, version)
  mkdirSync(metadata)
  copyFileSync(join(fixture, 'app.ico'), join(metadata, 'app.ico'))
  writeFileSync(join(metadata, 'release.json'), JSON.stringify({ ...release, appId, name: product }))
  run('tar.exe', ['-czf', archive, '--exclude=release.json', '-C', fixture, '.'], { timeout: 600000 })
  run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', '/DAPP_ID=' + appId, '/DPRODUCT=' + product,
    '/DVERSION=' + version, '/DPAYLOAD=' + metadata, '/DARCHIVE=' + archive, '/DOUTPUT=' + target,
    join(import.meta.dirname, 'installer.nsi')],
  { env: { ...process.env, NSISDIR: resolve(values.nsis) } })
  return target
}

function managePath(version) {
  return join(install, 'releases', version, 'manage.ps1')
}

function manage(version, action, ...extras) {
  return run(ps, ['-NoProfile', '-File', managePath(version), action, '-DataRoot', data, ...extras])
}

async function checkWeb(version) {
  const child = spawn(ps, ['-NoProfile', '-File', managePath(version), 'Launch', '-DataRoot', data, '-Port', '0', '-NoOpen'],
    { env: { ...process.env, NPM_CONFIG_OFFLINE: 'true', DEEPSEEK_API_KEY: '', DEEPSEEK_BASE_URL: 'http://127.0.0.1:9' },
      stdio: ['ignore', 'pipe', 'pipe'] })
  const finished = once(child, 'close')
  try {
    const launchUrl = await new Promise((resolveUrl, reject) => {
      const timer = setTimeout(() => reject(new Error('Installed Web startup timed out')), 45000)
      let output = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        output += chunk
        const url = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+)/.exec(output)
        if (!url) return
        clearTimeout(timer)
        resolveUrl(url[1])
      })
      child.stderr.resume()
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('exit', code => { clearTimeout(timer); reject(new Error('Installed Web exited with code ' + code)) })
    })
    const bootstrap = await fetch(launchUrl, { redirect: 'manual' })
    assert.equal(bootstrap.status, 303)
    const cookie = bootstrap.headers.getSetCookie()[0].split(';')[0]
    const root = await fetch(new URL('/', launchUrl), { headers: { cookie } })
    assert.equal(root.status, 200)
    const html = await root.text()
    assert.ok(html.includes('<title>具身波形</title>'), 'The Web document title should be 具身波形.')
    assert.ok(html.includes('@local/embodied-waveform-public'), 'The brand plugin should be in the browser boot graph.')
    assert.ok(html.includes('dsh-client-ui-conversation'), 'The conversation home should be in the browser boot graph.')
  } finally {
    if (child.exitCode === null && child.pid) {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    }
    await finished
  }
}

const oldInstaller = makeInstaller(previousPayload, previous)
const newInstaller = makeInstaller(payload, current)

try {
  run(oldInstaller, ['/S', '/D=' + install], { verbatim: true, timeout: 600000 })
  manage(previous.version, 'Probe')
  const oldProfile = join(data, 'home', 'profiles', previous.profile, 'package.json')
  const oldManifest = readFileSync(oldProfile, 'utf8')
  mkdirSync(dirname(sessionFile), { recursive: true })
  writeFileSync(sessionFile, 'fixture state before upgrade\n')
  manage(previous.version, 'Backup', '-File', backup)
  run(newInstaller, ['/S', '/D=' + install], { verbatim: true, timeout: 600000 })
  assert.ok(run('reg.exe', ['query', registryKey, '/v', 'DisplayVersion']).includes(current.version))
  assert.match(readFileSync(sessionFile, 'utf8'), /before upgrade/u)
  manage(current.version, 'Probe')
  assert.equal(readFileSync(oldProfile, 'utf8'), oldManifest)
  await checkWeb(current.version)
  if (values['verify-iq']) {
    const installedRuntime = join(install, 'releases', current.version, 'runtime')
    const testFile = join(import.meta.dirname, '../tests/ofdm-iq.test.mjs')
    const output = run(join(installedRuntime, 'node.exe'), ['--test', testFile], {
      env: { ...process.env, WAVEFORM_TEST_RUNTIME: installedRuntime }, timeout: 240000,
    })
    writeFileSync(join(scratch, 'ofdm-iq-test.txt'), output)
    console.log(output.trim())
  }
  run(oldInstaller, ['/S', '/D=' + install], { verbatim: true, expected: 3 })
  writeFileSync(sessionFile, 'changed since backup\n')
  manage(current.version, 'Restore', '-File', backup)
  assert.match(readFileSync(sessionFile, 'utf8'), /before upgrade/u)
  run(join(install, 'uninstall.exe'), ['/S', '_?=' + install], { verbatim: true, timeout: 1800000 })
  assert.equal(existsSync(join(install, 'releases')), false)
  assert.match(readFileSync(sessionFile, 'utf8'), /before upgrade/u)
  const result = { previous: previous.version, current: current.version, installed: true, webStarted: true,
    upgradePreservedData: true, downgradeRejected: true, restoreSucceeded: true, uninstallPreservedData: true,
    ...(values['verify-iq'] && { ofdmIqVerified: true }) }
  writeFileSync(join(scratch, 'result.json'), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify({ ...result, evidence: join(scratch, 'result.json') }))
} catch (error) {
  console.error('Qualification results retained at ' + scratch)
  throw error
}
