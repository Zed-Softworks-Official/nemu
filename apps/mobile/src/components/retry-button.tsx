import { RefreshCw } from 'lucide-react-native'
import { type ComponentProps, useState } from 'react'

import { Button } from '~/components/ui/button'

export function RetryButton({
    onRetry,
    disabled = false,
    size,
}: {
    onRetry: () => unknown
    disabled?: boolean
    size?: ComponentProps<typeof Button>['size']
}) {
    const [retrying, setRetrying] = useState(false)

    async function retry() {
        setRetrying(true)
        try {
            await onRetry()
        } finally {
            setRetrying(false)
        }
    }

    return (
        <Button
            busy={retrying}
            disabled={disabled || retrying}
            icon={RefreshCw}
            onPress={() => void retry()}
            size={size}
            title={retrying ? 'Trying again…' : 'Try again'}
            variant="outline"
        />
    )
}
