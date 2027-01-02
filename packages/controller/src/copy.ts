import {
    type ConnectionMode,
    type Device,
    type PairAgainReason,
    PLAN_CATALOG,
    roomDeletionSummary,
} from '@nemu/protocol'

export type AccessClientWord = 'phone' | 'browser'

export type Confirmation = {
    title: string
    body: string
    action: string
    busy: string
}

export const NO_ROOM = 'No Room'

export function removeDeviceConfirmation({
    name,
    protocol,
}: Pick<Device, 'name' | 'protocol'>): Confirmation {
    return {
        title: `Remove ${name} from this Home?`,
        body: `It will need to be set up again before you can use it. ${
            protocol === 'matter'
                ? 'On a power strip, this removes every outlet.'
                : 'If it runs on a battery, you may need to wake it first.'
        }`,
        action: 'Remove',
        busy: 'Removing…',
    }
}

export function deleteRoomConfirmation(options: {
    name: string
    deviceCount: number
    destination: string
}): Confirmation {
    return {
        title: `Delete ${options.name}?`,
        body: roomDeletionSummary(options.deviceCount, options.destination),
        action: 'Delete',
        busy: 'Deleting…',
    }
}

export function deleteAutomationConfirmation(name: string): Confirmation {
    return {
        title: `Delete ${name}?`,
        body: 'It stops running and its run history is deleted too, for everyone in the Home.',
        action: 'Delete',
        busy: 'Deleting…',
    }
}

export function removePersonConfirmation(options: {
    name: string
    home: string
    status: 'active' | 'pending'
}): Confirmation {
    const { name, home, status } = options
    return {
        title: `Remove ${name} from ${home}?`,
        body:
            status === 'pending'
                ? 'Their Invitation ends, so they can’t join unless an Owner invites them again.'
                : `Their Membership in ${home} ends. Every phone and browser they use with ${home} loses access.`,
        action: 'Remove',
        busy: 'Removing…',
    }
}

export function leaveHomeConfirmation(home: string): Confirmation {
    return {
        title: `Leave ${home}?`,
        body: `Your Membership in ${home} ends. Every phone and browser you use with ${home} loses access, including this one.`,
        action: 'Leave',
        busy: 'Leaving…',
    }
}

export function revokeAccessClientConfirmation(options: {
    name: string
    home: string
}): Confirmation {
    return {
        title: `Revoke ${options.name}?`,
        body: `It loses access to ${options.home}, and has to be paired again before it can come back.`,
        action: 'Revoke',
        busy: 'Revoking…',
    }
}

export function removeThisAccessClientConfirmation(options: {
    accessClient: AccessClientWord
    home: string
    reachable: boolean
}): Confirmation {
    const { accessClient, home, reachable } = options
    return {
        title: `Remove this ${accessClient} from ${home}?`,
        body: reachable
            ? `Only this ${accessClient} loses access to ${home}. Your other phones and browsers keep working.`
            : `The Controller can’t be reached, so this only clears ${home} from this ${accessClient}. ${home} still trusts this ${accessClient} until you or an Owner revokes it in the dashboard’s Settings.`,
        action: 'Remove',
        busy: 'Removing…',
    }
}

export const ROLL_BACK_CONFIRMATION: Confirmation = {
    title: 'Roll back to the previous Release?',
    body: 'The Controller restarts and goes back to the previous Release with the Home data saved before the last update. Changes made since then are lost.',
    action: 'Roll back',
    busy: 'Starting…',
}

export const DISCARD_AUTOMATION_CHANGES_CONFIRMATION: Confirmation = {
    title: 'Discard your changes to this Automation?',
    body: 'They haven’t been saved, and you can’t get them back.',
    action: 'Discard',
    busy: 'Discarding…',
}

export const CLEAR_LOCATION_CONFIRMATION: Confirmation = {
    title: 'Clear the Home location?',
    body: 'The saved coordinates are deleted. Automations that use sunrise or sunset skip their runs until you set a location again and edit them.',
    action: 'Clear',
    busy: 'Clearing…',
}

export function dismissNoticeConfirmation(
    accessClient: AccessClientWord
): Confirmation {
    return {
        title: 'Dismiss this notice?',
        body: `This notice won’t come back on this ${accessClient}.`,
        action: 'Dismiss',
        busy: 'Dismissing…',
    }
}

export function dismissAutomationNoticeConfirmation(
    notice: string,
    accessClient: AccessClientWord
): Confirmation {
    return {
        title: `Dismiss “${notice}”?`,
        body: `This notice won’t come back on this ${accessClient}. The Automation still shows what happened.`,
        action: 'Dismiss',
        busy: 'Dismissing…',
    }
}

export const REMOTE_ACCESS_NEEDS_PLAN = `Remote access needs a ${PLAN_CATALOG.supporter.name} Plan`

const WORKS_AT_HOME = 'This Home still works on the Home network.'

export const connectionCopy: Record<
    ConnectionMode,
    { label: string; detail: string }
> = {
    lan: {
        label: 'Home network',
        detail: 'Connected directly on the Home network.',
    },
    relay: {
        label: 'Relay',
        detail: 'Connected through the Relay, encrypted end to end.',
    },
    probing: {
        label: 'Connecting…',
        detail: 'Looking for the Controller on the Home network, then through the Relay.',
    },
    offline: {
        label: 'Offline',
        detail: 'The Controller can’t be reached.',
    },
    planRequired: {
        label: REMOTE_ACCESS_NEEDS_PLAN,
        detail: WORKS_AT_HOME,
    },
}

export const CONTROLLER_UNREACHABLE = 'Can’t reach the Controller'

export function unreachableCopy(
    mode: ConnectionMode,
    detail: string
): { title: string; description: string } {
    return mode === 'planRequired'
        ? {
              title: REMOTE_ACCESS_NEEDS_PLAN,
              description: `${WORKS_AT_HOME} ${detail}`,
          }
        : { title: CONTROLLER_UNREACHABLE, description: detail }
}

export const STALE_VALUES = 'What you see may be out of date.'
export const STALE_CONTROLS =
    'What you see may be out of date, and controls are off.'
export const NOTHING_QUEUED = 'Nothing is saved to send later.'

export const unreachableDetail = {
    controls: `${STALE_CONTROLS} ${NOTHING_QUEUED}`,
    values: STALE_VALUES,
    nothingLoaded: (what: string) =>
        `${what} appear here once it can be reached.`,
} as const

export const failureTitle = {
    addDevice: 'Couldn’t add the Device',
    answerApproval: 'Couldn’t answer the request',
    changeAutomation: 'Couldn’t change the Automation',
    changeDeviceRoom: 'Couldn’t change the Room',
    checkForUpdates: 'Couldn’t check for updates',
    clearLocation: 'Couldn’t clear the location',
    createAutomation: 'Couldn’t create the Automation',
    createRoom: 'Couldn’t create the Room',
    deleteAutomation: 'Couldn’t delete the Automation',
    deleteRoom: 'Couldn’t delete the Room',
    leaveHome: (home: string) => `Couldn’t leave ${home}`,
    listCloudBackups: 'Couldn’t list your Cloud backups',
    loadApprovals: 'Couldn’t load the approval requests',
    loadAutomation: 'Couldn’t load this Automation',
    loadAutomations: 'Couldn’t load the Automations',
    loadBackups: 'Couldn’t load the backups',
    loadDevice: 'Couldn’t load the Device',
    loadDeviceFields: 'Couldn’t load what your Devices can do',
    loadDevices: 'Couldn’t load the Devices',
    loadEnergy: 'Couldn’t load today’s energy',
    loadHomeMeter: 'Couldn’t load the Home meter',
    loadHomeTimeAndPlace: 'Couldn’t load the Home time and place',
    loadOlderRuns: 'Couldn’t load older runs',
    loadRooms: 'Couldn’t load the Rooms',
    loadRunHistory: 'Couldn’t load the run history',
    loadSystemStatus: 'Couldn’t load the System status',
    pairThisAccessClient: (accessClient: AccessClientWord) =>
        `Couldn’t pair this ${accessClient}`,
    refreshAutomation: 'Couldn’t refresh this Automation',
    refreshAutomations: 'Couldn’t refresh the Automations',
    refreshBackups: 'Couldn’t refresh the backups',
    refreshDevice: 'Couldn’t refresh the Device',
    refreshDevices: 'Couldn’t refresh the Devices',
    refreshEnergy: 'Couldn’t refresh today’s energy',
    refreshHomeTimeAndPlace: 'Couldn’t refresh the Home time and place',
    refreshRooms: 'Couldn’t refresh the Rooms',
    refreshSystemStatus: 'Couldn’t refresh the System status',
    removeDevice: 'Couldn’t remove the Device',
    removeThisAccessClient: (accessClient: AccessClientWord) =>
        `Couldn’t remove this ${accessClient}`,
    renameDevice: 'Couldn’t rename the Device',
    renameOutlet: 'Couldn’t rename the outlet',
    renameRoom: 'Couldn’t rename the Room',
    restoreBackup: 'Couldn’t restore this backup',
    restartService: (label: string) => `Couldn’t restart ${label}`,
    rollBack: 'Couldn’t roll back',
    runAutomation: 'Couldn’t run the Automation',
    saveAutomation: 'Couldn’t save the Automation',
    saveBackup: 'Couldn’t save the backup',
    saveDevice: 'Couldn’t save the Device',
    saveLocation: 'Couldn’t save the location',
    saveTimezone: 'Couldn’t save the timezone',
    saveUpdateWindow: 'Couldn’t save the Update window',
    signIn: 'Couldn’t sign in',
    signUp: 'Couldn’t sign up',
    startUpdate: 'Couldn’t start the update',
    takeCloudBackup: 'Couldn’t take a Cloud backup',
    turnOffHealthAlerts: 'Couldn’t turn off health alerts',
    turnOnHealthAlerts: 'Couldn’t turn on health alerts',
    findThisAccessClient: (accessClient: AccessClientWord) =>
        `Couldn’t use this ${accessClient}’s location`,
} as const

export const healthAlertsCopy = {
    title: 'Controller health alerts',
    description:
        'Get a notification when your Controller needs attention, and another when it has recovered. Notifications never say what’s wrong or name your Home.',
    toggle: 'Notify this phone',
    needsInternet: 'Turning alerts on or off needs the Internet.',
    needsPlan: `Alerts on a phone need a ${PLAN_CATALOG.supporter.name} Plan. Controller health is always on the System page.`,
    checkInternet: 'Check that this phone is online.',
    missingFromBuild: 'This version of Nemu can’t receive notifications.',
    blocked: {
        title: 'Notifications are off for Nemu',
        description:
            'Allow notifications in the phone’s settings to get health alerts.',
    },
} as const

export const ROOMS_MISSING_DETAIL = 'Devices are shown without their Rooms.'

export const roomChoiceMissing = {
    change: 'The Room can’t be changed until they load.',
    later: 'You can save the Device now and choose its Room later.',
} as const

export const renameCopy = {
    room: { title: 'Rename Room', label: 'Room name' },
    device: { title: 'Rename Device', label: 'Device name' },
    outlet: { title: 'Rename outlet', label: 'Outlet name' },
} as const

export const newRoomCopy = {
    title: 'New Room',
    description: 'Group Devices by where they are in your Home.',
    placeholder: 'Living room',
} as const

export const EMPTY_ROOM = 'No Devices in this Room.'

export const NO_CLOUD_BACKUPS = 'None of your Homes has a Cloud backup'

export function deviceOfflineCopy(hasControls: boolean): {
    title: string
    description: string
} {
    return {
        title: 'This Device is offline',
        description: hasControls
            ? 'You see its last known values, and its controls are off until it’s back.'
            : 'You see its last known values.',
    }
}

export function lastOwnerDetail(home: string): string {
    return `You are the only Owner of ${home}. Make someone else an Owner first, then leave.`
}

export function leavingNeedsController(accessClient: AccessClientWord): string {
    return `Leaving needs the Controller. You can still clear this Home from this ${accessClient}.`
}

export const noDevicesCopy = {
    title: 'No Devices yet',
    description: 'Add a Device to see and control it here.',
} as const

export const deviceNotFoundCopy = {
    title: 'Device not found',
    description: 'This Device is no longer in this Home.',
} as const

export const homeTimeAndPlaceCopy = {
    title: 'Home time and place',
    description:
        'Schedules run in the Home timezone. Sunrise and sunset use the Home location, rounded to about 1 km. Both stay on the Controller.',
    ownersOnly: 'Only Owners can change these.',
    noTimezone: 'Timezone not set',
    noLocation: 'Location not set',
    firstTimezone: 'Not set yet. The first timezone applies at once.',
    pickTimezone: 'Pick a timezone from the list.',
    bothCoordinates: 'Enter both a latitude and a longitude.',
    changeTimezone: 'Change timezone',
    changeLocation: 'Change location',
} as const

export const recoveryKeyCopy = {
    title: 'Your Recovery Key',
    description:
        'If you lose every phone and browser paired with this Home, this key lets you pair a new one as its Owner from the Home network, and it unlocks your Home’s backups. Write it down now: Nemu shows it only this once and can’t show it again.',
    storage:
        'Store it apart from your backups, phones and computers, so one loss can’t take them all.',
    stored: 'I’ve stored my Recovery Key',
} as const

export const approvalsCopy = {
    title: 'Approval requests',
    description:
        'A phone or browser on the Home network pairs without approval. Other requests wait here until someone in the Home approves them. Requests expire after 5 minutes.',
    empty: 'No phones or browsers are waiting for approval.',
    unreachable:
        'Approval requests appear here once the Controller is reached.',
} as const

export function awaitingApprovalDetail(options: {
    accessClient: AccessClientWord
    label?: string
    home: string
    expiresAt: string
}): string {
    const { accessClient, label, home, expiresAt } = options
    const name = label
        ? `this ${accessClient}, “${label}”,`
        : `this ${accessClient}`
    return `Approve ${name} from another phone or browser signed in to ${home}, or ask an Owner. It continues on its own once it is approved. The request expires at ${expiresAt}.`
}

export const pairingCopy = {
    waiting: 'Waiting for approval',
    cancelled: 'Pairing cancelled',
    cancelledDetail: (accessClient: AccessClientWord) =>
        `Nothing was saved on this ${accessClient}. You can try again when you are ready.`,
    looking: (home: string) => `Looking for ${home} on the Home network…`,
    checking: (home: string) => `Checking that this is ${home}…`,
    pairing: (home: string) => `Pairing with ${home}…`,
    invited: (home: string) => `You’re invited to ${home}`,
    join: 'Join it at home, on the Home network. Your Invitation is all it needs.',
    pairAtHome: (accessClient: AccessClientWord, home: string) =>
        `This ${accessClient} needs its own access to ${home}. Pair it at home, on the Home network. Your Account is all it needs.`,
    setUp: (accessClient: AccessClientWord, home: string) =>
        `You become the first Owner of ${home}. Stay on the Home network while this ${accessClient} sets it up. Only one Account can set up a new Controller.`,
} as const

export function pairAgainDetail(
    reason: PairAgainReason,
    { accessClient, home }: { accessClient: AccessClientWord; home: string }
): string {
    switch (reason) {
        case 'not_paired':
            return `This ${accessClient}’s keys for ${home} are gone. Pair it again at home.`
        case 'unknown_access_client':
            return `This ${accessClient} no longer has access to ${home}. It may have been removed. Pair it again at home.`
        case 'tombstoned_access_client':
            return `This ${accessClient} was removed from ${home}. Pair it again at home.`
        case 'membership_ended':
            return `You are no longer a Member of ${home}. Ask an Owner for a new Invitation.`
        default: {
            const _exhaustive: never = reason
            return _exhaustive
        }
    }
}

export function thisAccessClientCopy(accessClient: AccessClientWord): {
    title: string
    description: string
    remove: string
} {
    return {
        title: `This ${accessClient}`,
        description: `Remove only this ${accessClient}, or leave the Home.`,
        remove: `Remove this ${accessClient}`,
    }
}

export const addDeviceCopy = {
    matter: 'Matter',
    matterLogo: 'Look for the Matter logo on the Device or its box.',
    zigbee: 'Zigbee',
    zigbeeReady:
        'Reset the Device until its light blinks, and keep it near the Controller while it joins.',
    keepNear: 'Keep the Device powered and near the Controller.',
} as const

export function noCloudBackupTitle(nights: number): string {
    return `No Cloud backup has succeeded for ${nights} nights in a row`
}

export const restoreCopy = {
    downloading: (controller: string) =>
        `${controller} is downloading the Cloud backup…`,
    newerRelease: (release: string, controller: string) =>
        `This backup comes from Release ${release}, newer than ${controller} runs. Update ${controller} to that Release, then restore again.`,
    keyMissing: (accessClient: AccessClientWord) =>
        `This ${accessClient} doesn’t hold the key for this backup.`,
    retire: ({ home, controller }: { home: string; controller: string }) =>
        `Turn off the Controller ${home} ran on, for good. ${controller} takes over ${home} and its identity, and the old Controller can’t connect again.`,
    retired: 'The old Controller is turned off for good',
} as const

export const DEVICES_NOT_RETURNED = 'The Controller didn’t return its Devices.'

export function alreadyRemovedNotice(
    accessClient: AccessClientWord,
    home: string
): string {
    return `This ${accessClient} was already removed from ${home}.`
}

export const pageNotFoundCopy = {
    title: 'Page not found',
    description: 'This link doesn’t lead to a page in Nemu.',
    action: 'Go to Home',
} as const
