import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { brandPublicHome } from './public-home.mjs'
import { brandPublicRuntime } from './public-brand.mjs'
import { restrictPublicLanguages } from './public-languages.mjs'
import { simplifyPublicSidebar } from './public-sidebar.mjs'
import { validateBundledSkills } from './validate-bundled-skills.mjs'

const source = import.meta.dirname
const bundle = dirname(source)
const publicSource = join(bundle, 'public')
const root = resolve(bundle, '../..')
const registry = 'https://registry.npmjs.org'
const runtimeManifest = readJson(join(source, 'package.json'))
const bundleManifest = readJson(join(publicSource, 'package.json'))
const extensionsManifest = readJson(join(bundle, 'package.json'))
const product = readJson(join(source, 'product.json'))
const version = runtimeManifest.version
const { values } = parseArgs({ options: { output: { type: 'string' }, cache: { type: 'string' } } })
const output = resolve(values.output ?? join(root, '.cache/embodied-waveform/windows-release'))
const cache = resolve(values.cache ?? join(root, '.cache/embodied-waveform'))

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function run(command, args, cwd = root, env = process.env, capture = false) {
  const result = spawnSync(command, args, {
    cwd, env, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`)
  return result.stdout?.trim()
}

async function sha256(path) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return digest.digest('hex')
}

async function tool(filename, url, expected) {
  const path = join(cache, filename)
  if (!existsSync(path)) {
    const pending = join(cache, filename + '.' + process.pid + '.download')
    run('curl.exe', ['--fail', '--silent', '--show-error', '--location', '--retry', '2', '--output', pending, url])
    if (await sha256(pending) !== expected) throw new Error(`Checksum mismatch for ${filename}`)
    renameSync(pending, path)
  }
  if (await sha256(path) !== expected) throw new Error(`Cached input failed verification: ${path}`)
  return path
}

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build requires Windows x64.')
if (!/^\d+\.\d+\.\d+$/.test(version) || version !== bundleManifest.version) {
  throw new Error('Set the same stable version in the Bundle and Windows runtime manifests.')
}
if (bundleManifest.dependencies[extensionsManifest.name] !== extensionsManifest.version) {
  throw new Error('Match the public Bundle dependency to the version of the development Bundle.')
}
for (const key of ['dependencies', 'optionalDependencies']) {
  for (const [name, expected] of Object.entries(extensionsManifest[key] ?? {})) {
    if (runtimeManifest[key]?.[name] !== expected) throw new Error(`Windows runtime dependency differs: ${name}`)
  }
}
const commit = run('git', ['rev-parse', '--verify', 'HEAD'], root, process.env, true)
const changed = run('git', ['status', '--porcelain', '--', 'extensions/embodied-waveform'], root, process.env, true)
if (changed) throw new Error('Commit the product source in the Git checkout before building a release.')
const base = run('git', ['rev-parse', '--verify', 'dsh-v0.2.2-rc.5^{commit}'], root, process.env, true)
run('git', ['merge-base', '--is-ancestor', base, commit])
mkdirSync(output, { recursive: true })
mkdirSync(cache, { recursive: true })
const artifact = join(output, `embodied-waveform-${version}-win-x64-unsigned.exe`)
if (existsSync(artifact)) throw new Error(`Choose a fresh output directory for ${basename(artifact)}.`)
const stage = mkdtempSync(join(output, 'build-'))
console.log(`Windows staging directory: ${stage}`)
const lock = readJson(join(root, 'scripts/primary-runtime/lock.json'))
const nodeName = `node-v${lock.nodeVersion}-win-x64.zip`
const pnpmVersion = runtimeManifest.packageManager.split('@')[1]
if (pnpmVersion !== '11.28.5') throw new Error('Update the pinned pnpm archive checksum with packageManager.')
const [nodeArchive, pnpmArchive, nsisArchive] = await Promise.all([
  tool(nodeName, `https://nodejs.org/dist/v${lock.nodeVersion}/${nodeName}`, lock.targets['win-x64'].nodeSha256),
  tool(`pnpm-${pnpmVersion}.tgz`, `${registry}/pnpm/-/pnpm-${pnpmVersion}.tgz`,
    '1ef4e447a68713656064f3f174c0f44719960a043a3fe2299169d08cf1dbf8ee'),
  tool('nsis-3.0.4.1.7z',
    'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z',
    '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa'),
])
const tools = join(stage, 'tools')
const payload = join(stage, 'payload')
const runtime = join(payload, 'runtime')
mkdirSync(tools)
mkdirSync(runtime, { recursive: true })
run('tar.exe', ['-xf', nodeArchive, '-C', tools])
run('tar.exe', ['-xf', pnpmArchive, '-C', tools])
const nsis = join(tools, 'nsis')
mkdirSync(nsis)
run('tar.exe', ['-xf', nsisArchive, '-C', nsis])
const nodeRoot = join(tools, nodeName.replace(/\.zip$/, ''))
const node = join(runtime, 'node.exe')
copyFileSync(join(nodeRoot, 'node.exe'), node)
copyFileSync(join(nodeRoot, 'LICENSE'), join(runtime, 'LICENSE-Node.txt'))
const lockSha256 = await sha256(join(source, 'pnpm-lock.yaml'))
const dependencyProject = join(cache, `win-runtime-${lockSha256.slice(0, 20)}`)
mkdirSync(dependencyProject, { recursive: true })
for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
  copyFileSync(join(source, name), join(dependencyProject, name))
}
run(node, [join(tools, 'package/bin/pnpm.cjs'), 'install', '--prod', '--frozen-lockfile', '--ignore-scripts',
  '--store-dir', '.cache/pnpm-store', '--package-import-method', 'copy', '--registry=' + registry], dependencyProject,
{ ...process.env, PNPM_HOME: join(dependencyProject, '.cache/pnpm-home') })
cpSync(join(dependencyProject, 'node_modules'), join(runtime, 'node_modules'), { recursive: true, dereference: true })
restrictPublicLanguages(runtime)
simplifyPublicSidebar(runtime)
brandPublicHome(runtime)
brandPublicRuntime(runtime, root)
copyFileSync(join(source, 'pnpm-lock.yaml'), join(runtime, 'pnpm-lock.yaml'))
const publicPackage = join(stage, 'public-package')
cpSync(publicSource, publicPackage, { recursive: true })
copyFileSync(join(bundle, 'icon.svg'), join(publicPackage, 'icon.svg'))
copyFileSync(join(bundle, 'cordis.patch.yml'), join(publicPackage, 'extensions.patch.yml'))

function packBundle(directory, manifest) {
  const npm = join(nodeRoot, 'node_modules/npm/bin/npm-cli.js')
  const archive = run(node, [npm, 'pack', directory, '--ignore-scripts', '--pack-destination', stage, '--silent'],
    root, process.env, true)
  const tarball = join(stage, basename(archive))
  const target = join(runtime, 'node_modules', manifest.name)
  mkdirSync(target, { recursive: true })
  run('tar.exe', ['-xzf', tarball, '--strip-components', '1', '-C', target])
  return tarball
}

const publicArchive = packBundle(publicPackage, bundleManifest)
const extensionsArchive = packBundle(bundle, extensionsManifest)
// The CLI routes built-in imports through its dependency graph. Merely placing
// a Bundle beside the CLI lets profile composition find it, but cannot load its plugins.
const cliManifestPath = join(runtime, 'node_modules/@deepseek-ai/dsh/package.json')
const cliManifest = readJson(cliManifestPath)
cliManifest.dependencies[bundleManifest.name] = version
writeFileSync(cliManifestPath, JSON.stringify(cliManifest, null, 2) + '\n')
for (const name of ['app.ico', 'manage.ps1', 'profile', 'retire-theme.mjs', 'start.cmd', 'update.cmd', 'update-common.ps1']) {
  cpSync(join(source, name), join(payload, name), { recursive: true })
}
copyFileSync(join(root, 'LICENSE'), join(payload, 'LICENSE-DSH.txt'))
const ofdmSource = 'runtime/node_modules/@local/embodied-waveform/ofdm/runtime'
for (const file of ['COPYING', 'SOURCE.lock.json', 'worker.py', 'export_iq.py', 'single_carrier.py', 'single_carrier_grc.py']) {
  if (!existsSync(join(payload, ofdmSource, file))) throw new Error('The packaged waveform runtime is missing ' + file)
}
validateBundledSkills(runtime)
const notices = readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8').trimEnd()
writeFileSync(join(payload, 'THIRD_PARTY_NOTICES.md'), notices
  + '\n\n## gr-autopilot software simulation\n\n'
  + 'The bundled gr-autopilot Python source is distributed under GPL-3.0-or-later. See '
  + ofdmSource + '/COPYING and SOURCE.lock.json for the license, source and attribution.\n')
const release = { schema: 1, ...product, version, commit, upstreamCommit: base,
  node: lock.nodeVersion, dsh: runtimeManifest.dependencies['@deepseek-ai/dsh'],
  bundleSha256: await sha256(publicArchive), extensionsSha256: await sha256(extensionsArchive), lockSha256 }
writeFileSync(join(payload, 'release.json'), JSON.stringify(release, null, 2) + '\n', 'utf8')
const probeHome = join(stage, 'probe-data', 'home')
cpSync(join(payload, 'profile'), join(probeHome, 'profiles', product.profile), { recursive: true })
const cli = join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const config = run(node, [cli, '--profile', product.profile, '--dump-config'], runtime,
  { ...process.env, DSH_HOME: probeHome, DSH_AGENTS_HOME: join(stage, 'probe-data', 'agents'), DSH_TELEMETRY_MODE: 'DISABLED' }, true)
if (!config.includes('embodied-waveform-public-ui') || !config.includes('preset-embodied-waveform') || !config.includes('ofdm-tools')
    || !config.includes('single-carrier-tools') || !config.includes('waveform-skills') || !config.includes('dsh-knowledge/knowledge')) {
  throw new Error('Staged runtime did not resolve the public product Bundle and its extensions.')
}
const archive = join(stage, 'payload.tar.gz')
run('tar.exe', ['-czf', archive, '--exclude=release.json', '-C', payload, '.'])
run(join(nsis, 'Bin/makensis.exe'), ['/V2', '/INPUTCHARSET', 'UTF8', `/DAPP_ID=${product.appId}`, `/DVERSION=${version}`,
  `/DOUTPUT=${artifact}`, `/DARCHIVE=${archive}`, `/DPAYLOAD=${payload}`, join(source, 'installer.nsi')], source,
{ ...process.env, NSISDIR: nsis })
writeFileSync(artifact + '.json', JSON.stringify({ ...release, artifact: basename(artifact),
  sha256: await sha256(artifact), signed: false }, null, 2) + '\n', 'utf8')
try { rmSync(archive) }
catch (error) { console.warn(`Installer generated. Could not remove the temporary archive: ${error.message}`) }
console.log(artifact)
