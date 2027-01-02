import { createEnv } from '@t3-oss/env-core'
import { z } from 'zod'

export const env = createEnv({
    server: {
        CLERK_JWT_ISSUER_DOMAIN: z.string(),
        CLERK_WEBHOOK_SECRET: z.string().optional(),
        EXPO_ACCESS_TOKEN: z.string().optional(),
    },
    runtimeEnv: {
        CLERK_JWT_ISSUER_DOMAIN: process.env.CLERK_JWT_ISSUER_DOMAIN,
        CLERK_WEBHOOK_SECRET: process.env.CLERK_WEBHOOK_SECRET,
        EXPO_ACCESS_TOKEN: process.env.EXPO_ACCESS_TOKEN,
    },
})
