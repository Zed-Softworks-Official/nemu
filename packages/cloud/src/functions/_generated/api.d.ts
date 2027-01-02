/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as billing from '../billing.js'
import type * as clerk from '../clerk.js'
import type * as cloudBackups from '../cloudBackups.js'
import type * as controllerJwtActions from '../controllerJwtActions.js'
import type * as controllers from '../controllers.js'
import type * as crons from '../crons.js'
import type * as healthPush from '../healthPush.js'
import type * as http from '../http.js'
import type * as invitations from '../invitations.js'
import type * as migrations from '../migrations.js'
import type * as plans from '../plans.js'
import type * as polar from '../polar.js'
import type * as relay from '../relay.js'
import type * as setup from '../setup.js'
import type * as trials from '../trials.js'
import type * as usage from '../usage.js'

import type {
    ApiFromModules,
    FilterApi,
    FunctionReference,
} from 'convex/server'

declare const fullApi: ApiFromModules<{
    billing: typeof billing
    clerk: typeof clerk
    cloudBackups: typeof cloudBackups
    controllerJwtActions: typeof controllerJwtActions
    controllers: typeof controllers
    crons: typeof crons
    healthPush: typeof healthPush
    http: typeof http
    invitations: typeof invitations
    migrations: typeof migrations
    plans: typeof plans
    polar: typeof polar
    relay: typeof relay
    setup: typeof setup
    trials: typeof trials
    usage: typeof usage
}>

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
    typeof fullApi,
    FunctionReference<any, 'public'>
>

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
    typeof fullApi,
    FunctionReference<any, 'internal'>
>

export declare const components: {
    rateLimiter: import('@convex-dev/rate-limiter/_generated/component.js').ComponentApi<'rateLimiter'>
}
