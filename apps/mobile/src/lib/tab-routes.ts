/**
 * Every signed-in screen lives on one tab's Stack (see
 * `(tabs)/(home,devices,energy)`). Pushing a screen or a sheet onto the
 * active tab keeps the native tab bar under it.
 */
export type Tab = '(home)' | '(devices)' | '(energy)'

const TABS: readonly Tab[] = ['(home)', '(devices)', '(energy)']

function isTab(segment: string): segment is Tab {
    return TABS.some((tab) => tab === segment)
}

export function activeTab(segments: readonly string[]): Tab {
    return segments.find(isTab) ?? '(home)'
}

/** The Device sheet for one Device, on the active tab's Stack. */
export function deviceSheetHref(segments: readonly string[], deviceId: string) {
    return {
        pathname: `/(app)/(tabs)/${activeTab(segments)}/device/[deviceId]`,
        params: { deviceId },
    } as const
}

/** The update confirmation sheet, on the active tab's Stack. */
export function updateSheetHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/update` as const
}

/** The Room sheet for one Room, on the active tab's Stack. */
export function roomSheetHref(segments: readonly string[], roomId: string) {
    return {
        pathname: `/(app)/(tabs)/${activeTab(segments)}/room/[roomId]`,
        params: { roomId },
    } as const
}

/** The create-Room sheet, on the active tab's Stack. */
export function createRoomSheetHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/room/new` as const
}

/** The sheet for one Automation, on the active tab's Stack. */
export function automationSheetHref(
    segments: readonly string[],
    automationId: string
) {
    return {
        pathname: `/(app)/(tabs)/${activeTab(segments)}/automation/[automationId]`,
        params: { automationId },
    } as const
}

/** The new-Automation sheet, on the active tab's Stack. */
export function newAutomationSheetHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/automation/new` as const
}

/** The add-Device sheet, on the active tab's Stack. */
export function addDeviceHref(segments: readonly string[]) {
    return `/(app)/(tabs)/${activeTab(segments)}/add-device` as const
}

const TAB_ROOTS = {
    '(home)': '/(app)/(tabs)/(home)',
    '(devices)': '/(app)/(tabs)/(devices)/devices',
    '(energy)': '/(app)/(tabs)/(energy)/energy',
} as const satisfies Record<Tab, string>

type StackScreen = 'account' | 'automations' | 'rooms' | 'settings' | 'system'

const STACK_SCREENS: readonly StackScreen[] = [
    'account',
    'automations',
    'rooms',
    'settings',
    'system',
]

function isStackScreen(segment: string | undefined): segment is StackScreen {
    return STACK_SCREENS.some((screen) => screen === segment)
}

export function openScreenOrTabRootHref(segments: readonly string[]) {
    const tab = activeTab(segments)
    const screen = segments.at(-1)
    return isStackScreen(screen)
        ? (`/(app)/(tabs)/${tab}/${screen}` as const)
        : TAB_ROOTS[tab]
}
