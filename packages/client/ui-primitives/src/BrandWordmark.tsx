import type { IconProps } from './icons/props.ts'
import { FishLogo } from './FishLogo.tsx'

const wordmark = { zh: '具身波形' }

/** Display options for the product wordmark. */
export interface BrandWordmarkProps extends IconProps {
  /** Localized product name. Defaults to the Chinese wordmark. */
  label?: string | undefined
  /** Whether to include the leading waveform mark. */
  includeMark?: boolean | undefined
}

/**
 * Render the product name with its optional waveform mark.
 * @param props.label - localized product name.
 * @param props.size - line height in pixels.
 * @param props.className - host layout class.
 * @param props.includeMark - whether the surface has its own mark slot.
 * @returns the decorative wordmark.
 */
export function BrandWordmark({ label = wordmark.zh, size = 24, className, includeMark = true }: BrandWordmarkProps) {
  return <span className={className} aria-hidden="true" style={{
    display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap', fontSize: size * 0.7, lineHeight: size + 'px',
  }}>
    {includeMark && <FishLogo size={size} />}
    {label}
  </span>
}
