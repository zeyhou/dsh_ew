import type { IconProps } from './icons/props.ts'

/** Coordinate system of the waveform mark. */
export const FISH_LOGO_VIEWBOX = { width: 36, height: 36 }

/** Stroke geometry of the waveform mark. */
export const FISH_LOGO_PATH = 'M6 18h4l3.4-8 5.2 16 5.1-13 2.4 5H30'

/**
 * Render the waveform mark in the existing logo slot.
 * @param props.size - width in pixels.
 * @param props.className - host layout class.
 * @returns the decorative product mark.
 */
export function FishLogo({ size = 24, className }: IconProps) {
  return <svg width={size} height={size * 25 / 34} className={className} viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <path d="M6 18h24" stroke="#8499b2" strokeWidth="1.4" strokeLinecap="round" />
    <path d={FISH_LOGO_PATH} stroke="#3e8a94" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}
