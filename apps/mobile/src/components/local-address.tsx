import { cn } from '@nemu/ui/lib/utils'
import { useState } from 'react'
import { View } from 'react-native'

import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { Text } from '~/components/ui/text'
import {
    attemptText,
    type LinkAttempt,
    NO_CONTROLLER_FOUND,
    parseTypedAddress,
} from '~/lib/local-link-reach'

const LABEL = 'Controller IP address'

export function TypedAddressField(props: {
    address: string | null
    onChange: (address: string | null) => void
}) {
    const [text, setText] = useState('')
    const [invalid, setInvalid] = useState(false)

    if (props.address) {
        return (
            <View className="flex-row items-center justify-between gap-3">
                <Text className="min-w-0 flex-1 text-muted-foreground text-sm">
                    Also looking at {props.address}
                </Text>
                <Button
                    onPress={() => props.onChange(null)}
                    size="sm"
                    title="Forget address"
                    variant="ghost"
                />
            </View>
        )
    }

    const use = () => {
        const address = parseTypedAddress(text)
        setInvalid(address === null)
        if (address) {
            setText('')
            props.onChange(address)
        }
    }

    return (
        <View className="gap-2">
            <Text className="text-muted-foreground text-sm leading-relaxed">
                Can’t be found? Enter the Controller’s IP address. It stays on
                this phone.
            </Text>
            <View className="flex-row items-center gap-2">
                <Input
                    accessibilityLabel={LABEL}
                    autoCapitalize="none"
                    autoCorrect={false}
                    className={cn(
                        'min-w-0 flex-1',
                        invalid && 'border-destructive'
                    )}
                    inputMode="decimal"
                    onChangeText={(value) => {
                        setText(value)
                        setInvalid(false)
                    }}
                    onSubmitEditing={use}
                    placeholder="192.168.1.20"
                    value={text}
                />
                <Button
                    disabled={text.trim() === ''}
                    onPress={use}
                    size="lg"
                    title="Use address"
                    variant="outline"
                />
            </View>
            {invalid ? (
                <Text accessibilityRole="alert" className="text-sm">
                    Enter an IP address, like 192.168.1.20.
                </Text>
            ) : null}
        </View>
    )
}

export function LinkAttemptList(props: { attempts: LinkAttempt[] }) {
    const failed = props.attempts.filter(
        (attempt) => attempt.outcome !== 'connected'
    )
    if (props.attempts.length === 0) {
        return (
            <Text className="text-muted-foreground text-sm leading-relaxed">
                {NO_CONTROLLER_FOUND}
            </Text>
        )
    }
    if (failed.length === 0) return null
    return (
        <View accessibilityLabel="Addresses tried" className="gap-1">
            {failed.map((attempt) => (
                <Text
                    className="text-muted-foreground text-sm"
                    key={`${attempt.host}/${attempt.outcome}`}
                >
                    {attempt.host}
                    {attempt.typed ? ' (typed)' : ''}: {attemptText(attempt)}
                </Text>
            ))}
        </View>
    )
}
