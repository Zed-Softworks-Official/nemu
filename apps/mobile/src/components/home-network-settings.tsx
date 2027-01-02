import { connectionCopy, useController } from '@nemu/controller'
import { useRouter, useSegments } from 'expo-router'
import { View } from 'react-native'

import { ControllerSheet } from '~/components/controller-sheet'
import { useHomeSession } from '~/components/home-session'
import {
    AddressForm,
    LinkAttemptList,
    TypedAddress,
} from '~/components/local-address'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { isConnected } from '~/lib/connection'
import type { LocalLinkSearch } from '~/lib/local-link-search'
import { controllerAddressHref } from '~/lib/tab-routes'

const ENTER_ADDRESS = 'Enter IP address'

export function HomeNetworkSettings() {
    const router = useRouter()
    const segments = useSegments()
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
            {typedAddress ? (
                <TypedAddress
                    address={typedAddress}
                    onForget={() => setTypedAddress(null)}
                />
            ) : (
                <View className="flex-row">
                    <Button
                        onPress={() =>
                            router.push(controllerAddressHref(segments))
                        }
                        title={ENTER_ADDRESS}
                        variant="outline"
                    />
                </View>
            )}
        </View>
    )
}

export function ControllerAddressSheet({ onClose }: { onClose: () => void }) {
    const { setTypedAddress } = useHomeSession()
    return (
        <ControllerSheet onClose={onClose} title={ENTER_ADDRESS}>
            <AddressForm
                onUse={(address) => {
                    setTypedAddress(address)
                    onClose()
                }}
            />
        </ControllerSheet>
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
