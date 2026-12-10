/** Set the headline shipped in the Windows public profile. */
import { applyEdits, one, rewriteStagedClient, visit } from './staged-client.mjs'

/**
 * Brand the two headline entries in the pinned conversation dictionaries.
 * @param {string} runtime - Fresh Windows runtime.
 */
export function brandPublicHome(runtime) {
  rewriteStagedClient(runtime, 'ui-conversation', (source, factory) => {
    const headlines = []
    visit(factory, node => {
      if (node.type === 'Property' && node.key.value === 'hero.headline') headlines.push(node.value)
    })
    const edits = [
      ['探索未至之境', '智能生成波形'],
      ['Into the Unknown', 'Generate waveforms'],
    ].map(([original, title]) => {
      const { start, end } = one(headlines, node => node.type === 'TemplateLiteral'
        && node.expressions.length === 0 && node.quasis[0].value.cooked === original, `home headline ${original}`)
      return { start, end, text: JSON.stringify(title) }
    })
    return applyEdits(source, edits)
  })
}
