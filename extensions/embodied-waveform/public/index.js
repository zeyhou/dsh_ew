/** Serve the public profile's document title and brand icon. */
import { readFileSync } from 'node:fs'

const title = '具身波形'
const iconPath = '/embodied-waveform/icon.svg'

/** The Web server owns the index document and static resource routes. */
export const inject = ['webServer']

/**
 * Register the brand resources for the lifetime of the public Web profile.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context with a Web server.
 */
export function apply(ctx) {
  const icon = readFileSync(new URL('icon.svg', import.meta.url))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: iconPath,
    resource: async () => new Response(icon, {
      headers: { 'content-type': 'image/svg+xml', 'content-security-policy': "script-src 'none'" },
    }),
  }))
  ctx.effect(() => ctx.webServer.tapIndex(html => html
    .replace(/<title>[^<]*<\/title>/iu, '')
    .replace(/<link\b[^>]*\brel=["'](?:shortcut )?icon["'][^>]*>/giu, '')
    .replace(/<\/head>/iu, `<title>${title}</title><link rel="icon" type="image/svg+xml" href="${iconPath}">\n</head>`)))
}
