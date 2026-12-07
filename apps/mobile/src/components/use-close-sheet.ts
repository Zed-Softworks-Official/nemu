import { useNavigation, useRouter } from 'expo-router'
import { useCallback } from 'react'

export function useCloseSheet(): () => void {
    const navigation = useNavigation()
    const router = useRouter()
    return useCallback(() => {
        if (navigation.isFocused()) router.back()
    }, [navigation, router])
}
