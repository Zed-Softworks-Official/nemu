import { createEnv } from '@t3-oss/env-core'
import { z } from 'zod'

export const env = createEnv({
    server: {
        CLERK_JWT_ISSUER_DOMAIN: z.string(),
        /**
         * The Clerk webhook signing secret (`whsec_…`). Optional so tests
         * and local dev load without it; `/clerk/webhook` refuses with 503
         * while it is unset.
         */
        CLERK_WEBHOOK_SECRET: z.string().optional(),
    },
    runtimeEnv: {
        CLERK_JWT_ISSUER_DOMAIN: process.env.CLERK_JWT_ISSUER_DOMAIN,
        CLERK_WEBHOOK_SECRET: process.env.CLERK_WEBHOOK_SECRET,
    },
})
