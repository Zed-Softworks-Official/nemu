import { useNavigation, useRouter } from 'expo-router'
import { useCallback } from 'react'

export function useCloseRoute(): () => void {
    const navigation = useNavigation()
    const router = useRouter()
    return useCallback(() => {
        if (navigation.isFocused()) router.back()
    }, [navigation, router])
}
