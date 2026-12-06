import { createEnv } from '@t3-oss/env-core'
import { z } from 'zod'

// Only `auth.config.ts` imports this, and Convex requires every variable the
// auth config reads to be set before it accepts a push. Keep optional
// variables such as `CLERK_WEBHOOK_SECRET` out of here: read them from
// `process.env` where they are used.
export const env = createEnv({
    server: {
        CLERK_JWT_ISSUER_DOMAIN: z.string(),
    },
    runtimeEnv: {
        CLERK_JWT_ISSUER_DOMAIN: process.env.CLERK_JWT_ISSUER_DOMAIN,
    },
})
