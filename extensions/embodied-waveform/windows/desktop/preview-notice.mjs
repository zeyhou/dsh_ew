import { applyEdits, one, rewriteStagedClient } from '../staged-client.mjs'

/**
 * Remove the preview notice registration from the packaged desktop runtime.
 * @param {string} runtime - Desktop copy of the public Windows runtime.
 */
export function removeDesktopPreviewNotice(runtime) {
  rewriteStagedClient(runtime, 'ui-settings-models', (source, factory) => {
    const apply = one(factory, node => node.type === 'FunctionDeclaration' && node.id.name === 'apply', 'models client entry')
    const notice = one(apply.body.body, node => {
      if (node.type !== 'IfStatement' || node.alternate) return false
      const injection = node.consequent.expression
      const registration = injection?.arguments?.[1]?.body
      return injection?.callee?.property?.name === 'inject' && registration?.callee?.property?.name === 'register'
        && registration.arguments[0]?.properties?.some(({ key, value }) => key.name === 'id'
          && (value.value === 'welcome-notice' || value.quasis?.[0]?.value.cooked === 'welcome-notice'))
    }, 'preview notice registration')
    return applyEdits(source, [notice])
  })
}
