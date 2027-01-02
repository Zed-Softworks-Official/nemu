export const CONTROLLER_TABLES = [
    'spentControllerChallenges',
    'membershipRoutes',
    'invitations',
    'relayMessages',
    'setupOffers',
    'openClaimWindows',
    'cloudBackups',
    'cloudBackupHomes',
    'hostedHomes',
    'healthPushTokens',
    'homeUsage',
    'controllers',
] as const

export type ControllerTable = (typeof CONTROLLER_TABLES)[number]
