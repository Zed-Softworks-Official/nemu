/**
 * Every Convex table keyed by a Controller ID. Deregister deletes a
 * Controller's rows in this order, so the registry row goes last and a
 * Controller stays listed until everything else is gone. It leaves spent
 * challenges to expire. A Cloud backup's grants go with it.
 */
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
