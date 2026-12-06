import { cronJobs } from 'convex/server'
import { internal } from './_generated/api'

const crons = cronJobs()

crons.interval(
    'cleanup relay messages',
    { minutes: 5 },
    internal.relay.cleanup,
    {}
)

crons.interval(
    'cleanup connection setup',
    { minutes: 1 },
    internal.setup.cleanup,
    {}
)

crons.interval(
    'cleanup Controller challenges',
    { minutes: 5 },
    internal.controllers.cleanupChallenges,
    {}
)

crons.interval(
    'sweep Cloud backups',
    { hours: 1 },
    internal.cloudBackups.sweep,
    {}
)

crons.interval(
    'forget deleted Accounts',
    { hours: 24 },
    internal.clerk.pruneDeletedAccounts,
    {}
)

export default crons
