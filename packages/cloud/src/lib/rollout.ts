const on = (value: string | undefined) => value === 'true'

export function rollout() {
    return {
        billing: on(process.env.PLANS_BILLING),
        trials: on(process.env.PLANS_TRIALS),
        enforceHomes: on(process.env.PLANS_ENFORCE_HOMES),
        enforceStorage: on(process.env.PLANS_ENFORCE_STORAGE),
        enforceRelay: on(process.env.PLANS_ENFORCE_RELAY),
    }
}
