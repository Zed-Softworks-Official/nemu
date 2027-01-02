import { connectionCopy, useController } from '@nemu/controller'
import { View } from 'react-native'

import { useHomeSession } from '~/components/home-session'
import { LinkAttemptList, TypedAddressField } from '~/components/local-address'
import { Text } from '~/components/ui/text'
import { isConnected } from '~/lib/connection'
import type { LocalLinkSearch } from '~/lib/local-link-search'

export function HomeNetworkSettings() {
    const { status } = useController()
    const { localLinkSearch, typedAddress, setTypedAddress } = useHomeSession()

    return (
        <View className="gap-4">
            <View className="gap-1">
                <Text
                    accessibilityRole="header"
                    className="font-medium text-lg"
                >
                    {connectionCopy.lan.label}
                </Text>
                <View accessibilityLiveRegion="polite" className="gap-3">
                    {isConnected(status) ? (
                        <Text className="text-muted-foreground text-sm leading-relaxed">
                            {connectionCopy[status.mode].detail}
                        </Text>
                    ) : null}
                    <SearchResult search={localLinkSearch} />
                </View>
            </View>
            <TypedAddressField
                address={typedAddress}
                onChange={setTypedAddress}
            />
        </View>
    )
}

function SearchResult({ search }: { search: LocalLinkSearch }) {
    switch (search.kind) {
        case 'none':
            return null
        case 'failed':
            return <LinkAttemptList attempts={search.attempts} />
        case 'connected':
            return search.savedAddressFailure ? (
                <LinkAttemptList attempts={[search.savedAddressFailure]} />
            ) : null
    }
}
