import type { AuthConfig } from 'convex/server'
import { env } from '~/env'
import {
    CONTROLLER_JWT_AUDIENCE,
    CONTROLLER_JWT_ISSUER,
    controllerJwksDataUri,
} from '../lib/controllerAuth'

export default {
    providers: [
        {
            domain: env.CLERK_JWT_ISSUER_DOMAIN,
            applicationID: 'convex',
        },
        {
            type: 'customJwt',
            applicationID: CONTROLLER_JWT_AUDIENCE,
            issuer: CONTROLLER_JWT_ISSUER,
            jwks: controllerJwksDataUri(),
            algorithm: 'ES256',
        },
    ],
} satisfies AuthConfig
