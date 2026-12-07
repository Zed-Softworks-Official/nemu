import { createEnv } from '@t3-oss/env-nextjs'
import { z } from 'zod'

export const env = createEnv({
    server: {
        NODE_ENV: z.enum(['development', 'test', 'production']),
        CLERK_SECRET_KEY: z.string(),
    },

    client: {
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: z.string(),
        NEXT_PUBLIC_CONVEX_URL: z
            .string()
            .url()
            .transform((url) => url.replace(/\/$/, '')),
        NEXT_PUBLIC_CONVEX_SITE_URL: z
            .string()
            .url()
            .transform((url) => url.replace(/\/$/, ''))
            .optional(),
        NEXT_PUBLIC_CLOUD_BACKUP_CONVEX_URL: z.string().url().optional(),
        NEXT_PUBLIC_SITE_URL: z.string().url(),
        NEXT_PUBLIC_DASHBOARD_URL: z.string().url(),
        NEXT_PUBLIC_RELEASE_CHANNEL: z.enum(['stable', 'canary']).optional(),
        NEXT_PUBLIC_OTHER_DASHBOARD_URL: z.string().url().optional(),
    },

    runtimeEnv: {
        NODE_ENV: process.env.NODE_ENV,
        CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:
            process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
        NEXT_PUBLIC_CONVEX_URL: process.env.NEXT_PUBLIC_CONVEX_URL,
        NEXT_PUBLIC_CONVEX_SITE_URL: process.env.NEXT_PUBLIC_CONVEX_SITE_URL,
        NEXT_PUBLIC_CLOUD_BACKUP_CONVEX_URL:
            process.env.NEXT_PUBLIC_CLOUD_BACKUP_CONVEX_URL,
        NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
        NEXT_PUBLIC_DASHBOARD_URL: process.env.NEXT_PUBLIC_DASHBOARD_URL,
        NEXT_PUBLIC_RELEASE_CHANNEL: process.env.NEXT_PUBLIC_RELEASE_CHANNEL,
        NEXT_PUBLIC_OTHER_DASHBOARD_URL:
            process.env.NEXT_PUBLIC_OTHER_DASHBOARD_URL,
    },
    skipValidation: !!process.env.SKIP_ENV_VALIDATION,
    emptyStringAsUndefined: true,
})
