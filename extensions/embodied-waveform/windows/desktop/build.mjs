import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { removeDesktopPreviewNotice } from './preview-notice.mjs'
import { validateBundledSkills } from '../validate-bundled-skills.mjs'

const electronVersion = '44.7.0'
const electronFile = `electron-v${electronVersion}-win32-x64.zip`
const electronSha256 = 'eee30dc8fa1f5ea95490e59f44e46ea68dd24c6e93d22facf70fe5c2d4c2665c'
const source = import.meta.dirname
const { values } = parseArgs({ options: {
  payload: { type: 'string' }, output: { type: 'string' }, cache: { type: 'string' }, nsis: { type: 'string' },
  'prepare-only': { type: 'boolean' }, staged: { type: 'string' }, 'update-policy': { type: 'string' },
} })
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Desktop packaging requires Windows x64.')
if (!values.output || (!values.staged && (!values.payload || !values.cache)) || (!values['prepare-only'] && !values.nsis)) {
  throw new Error('Supply --output and either --payload plus --cache, or --staged. Supply --nsis when building the installer.')
}
if (values.staged && values['update-policy']) throw new Error('Set --update-policy when preparing the desktop application.')
const updatePolicy = values['update-policy'] ? readUpdatePolicy(resolve(values['update-policy'])) : undefined
const out = resolve(values.output)
mkdirSync(out, { recursive: true })

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`)
}

function json(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function readUpdatePolicy(file) {
  const { feed, publisherThumbprint } = json(file)
  const url = typeof feed === 'string' ? URL.parse(feed) : null
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash ||
      typeof publisherThumbprint !== 'string' || !/^[0-9a-f]{40}$/i.test(publisherThumbprint)) {
    throw new Error('Desktop update policy requires an HTTPS feed URL and a publisher certificate thumbprint.')
  }
  return { feed: url.href, publisherThumbprint }
}

async function digest(file) {
  const hash = createHash('sha256')
  for await (const block of createReadStream(file)) hash.update(block)
  return hash.digest('hex')
}

function productMetadata(payload) {
  const record = json(join(payload, 'release.json'))
  const modules = join(payload, 'runtime', 'node_modules', '@local')
  const publicBundle = json(join(modules, 'embodied-waveform-public', 'package.json'))
  const featureBundle = json(join(modules, 'embodied-waveform', 'package.json'))
  const profile = json(join(payload, 'profile', 'package.json'))
  if (record.platform !== 'win-x64' || record.profile !== 'embodied-waveform-public' ||
      !/^\d+\.\d+\.\d+$/.test(record.version) || record.version !== publicBundle.version ||
      publicBundle.dependencies[featureBundle.name] !== featureBundle.version ||
      !profile.dsh.profile.bundles.includes(publicBundle.name)) {
    throw new Error('The payload does not contain a matching public profile and bundles.')
  }
  validateBundledSkills(join(payload, 'runtime'))
  return { ...record, appId: 'com.embodiedwaveform.desktop', product: 'Embodied Waveform Desktop',
    electron: electronVersion, publicBundle: publicBundle.version, featureBundle: featureBundle.version }
}

async function prepare(payload, cache) {
  const release = productMetadata(payload)
  mkdirSync(cache, { recursive: true })
  const zip = join(cache, electronFile)
  if (!existsSync(zip)) {
    const download = zip + '.' + process.pid + '.download'
    run('curl.exe', ['--fail', '--silent', '--show-error', '--location', '--retry', '2', '--output', download,
      `https://github.com/electron/electron/releases/download/v${electronVersion}/${electronFile}`])
    if (await digest(download) !== electronSha256) throw new Error('Electron ZIP checksum mismatch.')
    renameSync(download, zip)
  } else if (await digest(zip) !== electronSha256) {
    throw new Error('Cached Electron ZIP checksum mismatch.')
  }
  const staging = mkdtempSync(join(out, 'stage-'))
  const app = join(staging, 'win-unpacked')
  const wrapper = join(app, 'resources', 'app')
  const stagedPayload = join(app, 'resources', 'waveform')
  mkdirSync(app)
  run('tar.exe', ['-xf', zip, '-C', app])
  renameSync(join(app, 'electron.exe'), join(app, 'EmbodiedWaveform.exe'))
  rmSync(join(app, 'resources', 'default_app.asar'), { force: true })
  mkdirSync(wrapper)
  for (const name of ['main.cjs', 'loading.html', 'loading.js', 'skill-source.mjs', 'update.ps1', 'app-menu.cjs',
    'desktop-copy.json', 'caption.cjs', 'dialog.cjs', 'dialog-preload.cjs', 'dialog.html', 'dialog.css']) {
    copyFileSync(join(source, name), join(wrapper, name))
  }
  copyFileSync(join(dirname(source), 'update-common.ps1'), join(wrapper, 'update-common.ps1'))
  if (updatePolicy) writeFileSync(join(wrapper, 'update-policy.json'), JSON.stringify(updatePolicy, null, 2) + '\n')
  copyFileSync(join(payload, 'app.ico'), join(wrapper, 'app.ico'))
  writeFileSync(join(wrapper, 'package.json'), JSON.stringify({
    name: 'embodied-waveform-desktop', productName: '具身波形', version: release.version, main: 'main.cjs', private: true,
    appId: release.appId, installerProductName: '具身波形桌面版',
    profile: release.profile, publicBundle: release.publicBundle, featureBundle: release.featureBundle,
  }) + '\n')
  mkdirSync(stagedPayload)
  for (const name of ['LICENSE-DSH.txt', 'THIRD_PARTY_NOTICES.md', 'profile', 'release.json', 'runtime']) {
    cpSync(join(payload, name), join(stagedPayload, name), { recursive: true })
  }
  removeDesktopPreviewNotice(join(stagedPayload, 'runtime'))
  console.log('Prepared desktop application:', app)
  return app
}

const app = values.staged ? resolve(values.staged) : await prepare(resolve(values.payload), resolve(values.cache))
if (!values['prepare-only']) {
  const payload = join(app, 'resources', 'waveform')
  const release = productMetadata(payload)
  const exe = join(out, `embodied-waveform-desktop-${release.version}-win-x64-unsigned.exe`)
  if (existsSync(exe)) throw new Error('Choose a fresh output directory for the desktop installer.')
  const build = mkdtempSync(join(out, 'installer-'))
  const archive = join(build, 'payload.tar.gz')
  const icon = join(app, 'resources', 'app', 'app.ico')
  const nsis = resolve(values.nsis)
  if (!existsSync(join(app, 'EmbodiedWaveform.exe'))) throw new Error('The staged Electron executable is missing.')
  run('tar.exe', ['-czf', archive, '-C', app, '.'])
  const pending = join(build, basename(exe))
  run(join(nsis, 'Bin', 'makensis.exe'), ['/V2', '/INPUTCHARSET', 'UTF8',
    '/DVERSION=' + release.version, '/DOUTPUT=' + pending, '/DICON=' + icon, '/DARCHIVE=' + archive,
    join(source, 'installer.nsi')], { cwd: dirname(source), env: { ...process.env, NSISDIR: nsis } })
  const sha256 = await digest(pending)
  renameSync(pending, exe)
  writeFileSync(exe + '.json', JSON.stringify({ ...release, artifact: basename(exe), sha256, signed: false }, null, 2) + '\n')
  writeFileSync(join(out, 'SHA256SUMS.txt'), sha256 + '  ' + basename(exe) + '\n')
  rmSync(archive)
  console.log(exe)
}
