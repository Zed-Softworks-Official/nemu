import {
    accessAlreadyRemoved,
    alreadyRemovedNotice,
    failureTitle,
    lastOwnerDetail,
    leaveHomeConfirmation,
    leavingNeedsController,
    removeThisAccessClientConfirmation,
    thisAccessClientCopy,
    useController,
} from '@nemu/controller'
import { ApiError } from '@nemu/protocol'
import { useState } from 'react'
import { View } from 'react-native'

import { Confirmation } from '~/components/confirmation'
import { useHomeSession } from '~/components/home-session'
import { Button } from '~/components/ui/button'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { errorMessage, isConnected } from '~/lib/connection'

const THIS_PHONE = thisAccessClientCopy('phone')

type Action = 'remove' | 'leave'

type Asked = { action: Action; reachable: boolean }

type Refusal = { action: Action; message: string }

export function HomeAccessSettings() {
    const { activeHome, clearPairing, switchHome } = useHomeSession()
    const { status, revokeCurrentAccessClient, leaveHome } = useController()
    const live = isConnected(status)
    const [asked, setAsked] = useState<Asked | null>(null)
    const [wasLive, setWasLive] = useState(live)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<Refusal | null>(null)

    if (wasLive !== live) {
        setWasLive(live)
        if (!busy) setAsked(null)
    }

    if (!activeHome) return null
    const home = activeHome.name

    async function run({ action, reachable }: Asked) {
        if (!reachable) {
            clearPairing()
            return
        }
        setBusy(true)
        setError(null)
        try {
            if (action === 'remove') {
                await revokeCurrentAccessClient()
                clearPairing()
            } else {
                await leaveHome()
                clearPairing()
                switchHome()
            }
        } catch (cause) {
            if (accessAlreadyRemoved(cause)) {
                if (action === 'leave') {
                    await revokeCurrentAccessClient().catch(() => {})
                }
                clearPairing(alreadyRemovedNotice('phone', home))
                return
            }
            setError({ action, message: describeRefusal(cause, home) })
            setBusy(false)
            setAsked(null)
        }
    }

    function ask(action: Action) {
        setError(null)
        setAsked({ action, reachable: live })
    }

    return (
        <View className="gap-3">
            <View className="gap-1">
                <Text
                    accessibilityRole="header"
                    className="font-medium text-lg"
                >
                    {THIS_PHONE.title}
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {THIS_PHONE.description}
                </Text>
            </View>
            {asked ? (
                <Confirmation
                    busy={busy}
                    copy={
                        asked.action === 'leave'
                            ? leaveHomeConfirmation(home)
                            : removeThisAccessClientConfirmation({
                                  accessClient: 'phone',
                                  home,
                                  reachable: asked.reachable,
                              })
                    }
                    onCancel={() => setAsked(null)}
                    onConfirm={() => void run(asked)}
                />
            ) : (
                <View className="flex-row flex-wrap gap-2">
                    <Button
                        disabled={status.mode === 'probing'}
                        onPress={() => ask('remove')}
                        title={THIS_PHONE.remove}
                        variant="outline"
                    />
                    <Button
                        disabled={!live}
                        onPress={() => ask('leave')}
                        title={`Leave ${home}`}
                        variant="destructive"
                    />
                </View>
            )}
            {live || asked ? null : (
                <Text className="text-muted-foreground text-sm">
                    {leavingNeedsController('phone')}
                </Text>
            )}
            {error ? (
                <Notice
                    description={error.message}
                    title={
                        error.action === 'leave'
                            ? failureTitle.leaveHome(home)
                            : failureTitle.removeThisAccessClient('phone')
                    }
                    tone="destructive"
                />
            ) : null}
        </View>
    )
}

function describeRefusal(cause: unknown, home: string): string {
    if (cause instanceof ApiError && cause.code === 'last_owner') {
        return lastOwnerDetail(home)
    }
    return errorMessage(cause, 'The Controller did not accept the request.')
}
