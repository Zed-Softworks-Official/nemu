import { healthAlertsCopy } from '@nemu/controller'
import Constants from 'expo-constants'
import * as Notifications from 'expo-notifications'
import { Platform } from 'react-native'

const HEALTH_CHANNEL = 'controller-health'

export const canNotify = Platform.OS !== 'web'

if (canNotify) {
    Notifications.setNotificationHandler({
        handleNotification: async () => ({
            shouldShowBanner: true,
            shouldShowList: true,
            shouldPlaySound: true,
            shouldSetBadge: false,
        }),
    })
}

export async function notificationsAllowed(): Promise<boolean> {
    return (await Notifications.getPermissionsAsync()).granted
}

export async function askToNotify(): Promise<boolean> {
    if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync(HEALTH_CHANNEL, {
            name: healthAlertsCopy.title,
            importance: Notifications.AndroidImportance.HIGH,
        })
    }
    return (await Notifications.requestPermissionsAsync()).granted
}

export function pushProjectId(): string | null {
    return (
        Constants.easConfig?.projectId ??
        Constants.expoConfig?.extra?.eas?.projectId ??
        null
    )
}

export async function phonePushToken(): Promise<string> {
    const projectId = pushProjectId()
    if (!projectId) throw new Error(healthAlertsCopy.missingFromBuild)
    return (await Notifications.getExpoPushTokenAsync({ projectId })).data
}

export async function stopPhoneNotifications(): Promise<void> {
    if (canNotify) await Notifications.unregisterForNotificationsAsync()
}
