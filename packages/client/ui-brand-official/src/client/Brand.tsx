import { BrandWordmark, FishLogo } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarBrandMarkOwnerProps, SidebarBrandNameOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the waveform mark at the sidebar's requested size.
 * @param props - Host-supplied mark presentation.
 * @returns the product mark.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return <FishLogo size={size} />
}

/**
 * Render the product wordmark.
 * @param props - Localized brand name supplied by the sidebar.
 * @returns the name without the sidebar's separate mark.
 */
export function OfficialBrandName({ label }: SidebarBrandNameOwnerProps) {
  return <BrandWordmark label={label} includeMark={false} />
}
