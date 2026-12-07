import * as Device from 'expo-device'

export function clientLabel(): string {
    return Device.deviceName ?? Device.modelName ?? 'Nemu mobile'
}
