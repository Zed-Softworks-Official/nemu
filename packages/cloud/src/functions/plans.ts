import { v } from 'convex/values'
import { authedAction } from '../lib/customFunctions'
import { isTrialActive, trialError } from '../lib/trials'
import { startTrial as startHomeTrial } from './trials'

export const startTrial = authedAction({
    args: { controllerId: v.string() },
    returns: v.object({ endsAt: v.number() }),
    handler: async (ctx, { controllerId }) => {
        const trial = await startHomeTrial(
            ctx,
            ctx.identity.subject,
            controllerId
        )
        if (!isTrialActive(trial)) throw trialError('trial_used')
        return { endsAt: trial.endsAt }
    },
})
