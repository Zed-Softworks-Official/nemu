export type Tab = '(home)' | '(devices)' | '(energy)'

const TABS: readonly Tab[] = ['(home)', '(devices)', '(energy)']

function isTab(segment: string): segment is Tab {
    return TABS.some((tab) => tab === segment)
}

export function activeTab(segments: readonly string[]): Tab {
    return segments.find(isTab) ?? '(home)'
}

export function deviceSheetHref(segments: readonly string[], deviceId: string) {
    return {
        pathname: `/(app)/(tabs)/${activeTab(segments)}/device/[deviceId]`,
        params: { deviceId },
    } as const
}

export function renameDeviceHref(
    segments: readonly string[],
    deviceId: string
) {
    return {
        pathname: `/(app)/(tabs)/${activeTab(segments)}/device/[deviceId]/rename`,
        params: { deviceId },
    } as const
}

export function updateSheetHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/update` as const
}

export function roomSheetHref(segments: readonly string[], roomId: string) {
    return {
        pathname: `/(app)/(tabs)/${activeTab(segments)}/room/[roomId]`,
        params: { roomId },
    } as const
}

export function renameRoomHref(segments: readonly string[], roomId: string) {
    return {
        pathname: `/(app)/(tabs)/${activeTab(segments)}/room/[roomId]/rename`,
        params: { roomId },
    } as const
}

export function newRoomHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/room/new` as const
}

export function automationSheetHref(
    segments: readonly string[],
    automationId: string
) {
    return {
        pathname: `/(app)/(tabs)/${activeTab(segments)}/automation/[automationId]`,
        params: { automationId },
    } as const
}

export function newAutomationHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/automation/new` as const
}

export function addDeviceHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/add-device` as const
}

export function homeTimezoneHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/home-timezone` as const
}

export function homeLocationHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/home-location` as const
}

export function controllerAddressHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/settings/controller-address` as const
}

export function joinWifiHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/settings/join-wifi` as const
}

export function systemHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/system` as const
}

const TAB_ROOTS = {
    '(home)': '/(app)/(tabs)/(home)',
    '(devices)': '/(app)/(tabs)/(devices)/devices',
    '(energy)': '/(app)/(tabs)/(energy)/energy',
} as const satisfies Record<Tab, string>

type StackScreen =
    | 'account'
    | 'automations'
    | 'plan'
    | 'rooms'
    | 'settings'
    | 'system'

const STACK_SCREENS: readonly StackScreen[] = [
    'account',
    'automations',
    'plan',
    'rooms',
    'settings',
    'system',
]

function isStackScreen(segment: string | undefined): segment is StackScreen {
    return STACK_SCREENS.some((screen) => screen === segment)
}

export function openScreenOrTabRootHref(segments: readonly string[]) {
    const tab = activeTab(segments)
    const screen = showsUpdates(segments) ? 'settings' : segments.at(-1)
    return isStackScreen(screen)
        ? (`/(app)/(tabs)/${tab}/${screen}` as const)
        : TAB_ROOTS[tab]
}

export function showsSettings(segments: readonly string[]): boolean {
    return segments.includes('settings')
}

export function showsUpdates(segments: readonly string[]): boolean {
    return showsSettings(segments) || segments.at(-1) === 'update'
}
