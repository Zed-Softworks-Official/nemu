import { createEnv } from '@t3-oss/env-core'
import { z } from 'zod'

export const env = createEnv({
    clientPrefix: 'EXPO_PUBLIC_',
    client: {
        EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: z.string(),
        EXPO_PUBLIC_CONVEX_URL: z
            .string()
            .url()
            .transform((url) => url.replace(/\/$/, '')),
    },
    runtimeEnvStrict: {
        EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY:
            process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY,
        EXPO_PUBLIC_CONVEX_URL: process.env.EXPO_PUBLIC_CONVEX_URL,
    },
    skipValidation: !!process.env.SKIP_ENV_VALIDATION,
    emptyStringAsUndefined: true,
})
