import { z } from 'zod'

export const networkConnectionSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('ethernet'),
        interface: z.string(),
        connected: z.boolean(),
        addresses: z.array(z.string()),
    }),
    z.object({
        kind: z.literal('wifi'),
        interface: z.string(),
        connected: z.boolean(),
        addresses: z.array(z.string()),
        ssid: z.string().nullable(),
        signal: z.number().int().min(0).max(100).nullable(),
    }),
])
export type NetworkConnection = z.infer<typeof networkConnectionSchema>

export const wifiChangeFailureSchema = z.enum([
    'wrongPassword',
    'networkNotFound',
    'noAddress',
    'notConfirmed',
    'unknown',
])
export type WifiChangeFailure = z.infer<typeof wifiChangeFailureSchema>

export const wifiChangeSchema = z.object({
    id: z.string(),
    ssid: z.string(),
    step: z.enum(['joining', 'awaitingConfirmation']),
    secondsLeft: z.number().int().nonnegative(),
})
export type WifiChange = z.infer<typeof wifiChangeSchema>

export const wifiChangeResultSchema = z.discriminatedUnion('outcome', [
    z.object({
        id: z.string(),
        ssid: z.string(),
        outcome: z.literal('joined'),
    }),
    z.object({
        id: z.string(),
        ssid: z.string(),
        outcome: z.literal('rolledBack'),
        reason: wifiChangeFailureSchema.catch('unknown'),
    }),
])
export type WifiChangeResult = z.infer<typeof wifiChangeResultSchema>

export const controllerNetworkSchema = z.discriminatedUnion('available', [
    z.object({ available: z.literal(false) }),
    z.object({
        available: z.literal(true),
        connections: z.array(networkConnectionSchema),
        savedWifi: z
            .object({
                ssid: z.string(),
                canForget: z.boolean(),
            })
            .nullable(),
        change: wifiChangeSchema.nullable(),
        lastChange: wifiChangeResultSchema.nullable(),
    }),
])
export type ControllerNetwork = z.infer<typeof controllerNetworkSchema>

export const controllerWifiNetworkSchema = z.object({
    ssid: z.string(),
    signal: z.number().int().min(0).max(100),
    needsPassword: z.boolean(),
})
export type ControllerWifiNetwork = z.infer<typeof controllerWifiNetworkSchema>

export const joinControllerWifiRequestSchema = z.object({
    ssid: z.string().min(1),
    password: z.string().optional(),
})
export type JoinControllerWifiRequest = z.infer<
    typeof joinControllerWifiRequestSchema
>

export const controllerNetworkRequestSchemas = [
    z.object({ type: z.literal('getControllerNetwork') }),
    z.object({ type: z.literal('listControllerWifiNetworks') }),
    joinControllerWifiRequestSchema.extend({
        type: z.literal('joinControllerWifi'),
    }),
    z.object({
        type: z.literal('confirmControllerWifi'),
        changeId: z.string().min(1),
    }),
    z.object({ type: z.literal('forgetControllerWifi') }),
] as const

export const controllerNetworkReplySchemas = [
    z.object({
        type: z.literal('controllerNetwork'),
        network: controllerNetworkSchema,
    }),
    z.object({
        type: z.literal('controllerWifiNetworks'),
        networks: z.array(controllerWifiNetworkSchema),
    }),
] as const

export const controllerNetworkErrorCode = {
    ownerRequired: 'owner_required',
    unavailable: 'controller_network_unavailable',
    deviceBeingAdded: 'commissioning_running',
    changeRunning: 'wifi_change_running',
    noSuchChange: 'wifi_change_not_found',
    notJoinedYet: 'wifi_change_not_joined',
    invalidNetwork: 'invalid_wifi_network',
    invalidPassword: 'invalid_wifi_password',
    onlyConnection: 'only_connection',
    nothingSaved: 'no_saved_wifi',
} as const
export type ControllerNetworkErrorCode =
    (typeof controllerNetworkErrorCode)[keyof typeof controllerNetworkErrorCode]
