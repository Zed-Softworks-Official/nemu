import * as Device from 'expo-device'

/** The label this phone pairs under: what approvers see in their list. */
export function clientLabel(): string {
    return Device.deviceName ?? Device.modelName ?? 'Nemu mobile'
}
