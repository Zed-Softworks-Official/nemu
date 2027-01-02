import { usePathname, useSearchParams } from 'next/navigation'

const SETTINGS_PATH = '/settings'

export const INVITE_PATH = '/settings/invite'
export const INVITE_LABEL = 'Invite someone'

export const SETTINGS_SECTIONS = [
    { id: 'general', label: 'General' },
    { id: 'updates', label: 'Updates' },
    { id: 'network', label: 'Network' },
    { id: 'people', label: 'People' },
    { id: 'access-clients', label: 'Access Clients' },
] as const

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id']

export function settingsSectionHref(id: SettingsSectionId): string {
    return `${SETTINGS_PATH}?section=${id}`
}

export function useSettingsSection(): SettingsSectionId | null {
    const pathname = usePathname()
    const asked = useSearchParams().get('section')
    if (pathname !== SETTINGS_PATH) return null
    return SETTINGS_SECTIONS.find(({ id }) => id === asked)?.id ?? 'general'
}
