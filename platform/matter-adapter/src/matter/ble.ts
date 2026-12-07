export type BleSettings =
    | { enabled: true; hciId: number }
    | { enabled: false; reason: string }

type Env = Readonly<Record<string, string | undefined>>

export interface BleHost {
    platform: NodeJS.Platform
    exists(path: string): boolean
}

export function bleFromEnv(env: Env, host: BleHost): BleSettings {
    const mode =
        (env.MATTER_BLE_ENABLE ?? 'auto').trim().toLowerCase() || 'auto'
    const raw = env.MATTER_BLE_HCI_ID?.trim()
    const hciId = raw && /^\d+$/.test(raw) ? Number(raw) : 0
    if (['0', 'false', 'no', 'off'].includes(mode))
        return { enabled: false, reason: 'MATTER_BLE_ENABLE is false' }
    if (['1', 'true', 'yes', 'on'].includes(mode))
        return { enabled: true, hciId }
    if (host.platform !== 'linux')
        return {
            enabled: false,
            reason: `no HCI adapter on ${host.platform} (set MATTER_BLE_ENABLE=true to try)`,
        }
    if (!host.exists(`/sys/class/bluetooth/hci${hciId}`))
        return { enabled: false, reason: `no Bluetooth adapter hci${hciId}` }
    return { enabled: true, hciId }
}
