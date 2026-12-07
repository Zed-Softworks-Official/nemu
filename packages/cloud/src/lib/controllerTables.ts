export const CONTROLLER_TABLES = [
    'spentControllerChallenges',
    'membershipRoutes',
    'invitations',
    'relayMessages',
    'setupOffers',
    'openClaimWindows',
    'cloudBackups',
    'cloudBackupHomes',
    'controllers',
] as const

export type ControllerTable = (typeof CONTROLLER_TABLES)[number]
