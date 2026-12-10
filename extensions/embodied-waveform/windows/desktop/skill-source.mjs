import { realpath } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const [runtime, mode] = process.argv.slice(2)
if (!runtime || !process.env.DSH_HOME || !process.env.DSH_AGENTS_HOME) {
  throw new Error('Supply the packaged runtime and the two desktop data roots.')
}

const label = '具身波形内置'
const sourceParts = ['node_modules', '@local', 'embodied-waveform', 'skills']
const path = await realpath(join(runtime, ...sourceParts))
const library = join(runtime, 'node_modules', 'dsh-plugin-tool-management', 'lib', 'skills')
const { addCustomRoot } = await import(pathToFileURL(join(library, 'core.js')))
const { customRootKey } = await import(pathToFileURL(join(library, 'skill-roots.js')))
const { customRootsFromState, readManagerState, state, writeManagerState } =
  await import(pathToFileURL(join(library, 'manager-state.js')))

const key = customRootKey(path)
const existing = await readManagerState()
if (!existing.writable) throw new Error('The Tool Management skills state cannot be written.')

const roots = customRootsFromState(existing.state)
if (!roots.some(root => root.key === key)) {
  const releases = resolve(await realpath(runtime), '../../../..')
  const previous = roots.find(root => {
    if (root.label !== label) return false
    const [version, ...parts] = relative(releases, root.path).split(sep)
    return /^\d+\.\d+\.\d+$/.test(version) &&
      parts.join('/') === ['resources', 'waveform', 'runtime', ...sourceParts].join('/')
  })
  if (!previous) {
    const added = await addCustomRoot(path, label)
    if (added.ok === false) throw new Error(added.error)
  } else {
    const settings = existing.state
    const previousKey = previous.key
    settings.customRoots = settings.customRoots.map(root => root.key === previousKey ? { ...root, key, path } : root)
    for (const field of ['sources', 'enabledSkills', 'disabledSkills']) {
      if (Object.hasOwn(settings[field], previousKey)) {
        settings[field][key] = settings[field][previousKey]
        delete settings[field][previousKey]
      }
    }
    for (const field of ['removedSources', 'forgottenSources']) {
      settings[field] = settings[field].map(item => item === previousKey ? key : item)
    }
    for (const [name, value] of Object.entries(settings.preferredSkills)) {
      if (value === previousKey) settings.preferredSkills[name] = key
    }
    await writeManagerState(settings)
  }
}

if (mode === '--verify') {
  const result = await state()
  const root = result.roots.find(item => item.key === key)
  if (!root) throw new Error('Tool Management did not return the bundled source.')
  console.log(JSON.stringify({ label: root.label, enabled: root.enabled, readonly: !root.mutable,
    skills: root.skills.map(skill => skill.name).sort() }))
}
