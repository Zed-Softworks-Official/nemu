import { pageNotFoundCopy } from '@nemu/controller'
import { Stack, useRouter } from 'expo-router'
import { FileQuestion } from 'lucide-react-native'
import { View } from 'react-native'

import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'

export default function NotFoundRoute() {
    const router = useRouter()
    return (
        <View className="flex-1 justify-center bg-background">
            <Stack.Screen options={{ headerShown: false }} />
            <Empty
                description={pageNotFoundCopy.description}
                icon={FileQuestion}
                title={pageNotFoundCopy.title}
            >
                <Button
                    onPress={() => router.replace('/')}
                    title={pageNotFoundCopy.action}
                />
            </Empty>
        </View>
    )
}
