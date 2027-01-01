import { PAIR_AGAIN_ERROR_CODES, useController } from '@nemu/controller'
import { ApiError } from '@nemu/protocol'
import { ServerOff } from 'lucide-react-native'
import { useState } from 'react'
import { View } from 'react-native'

import { useHomeSession } from '~/components/home-session'
import { Button } from '~/components/ui/button'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { errorMessage, isConnected } from '~/lib/connection'

type Pending = 'remove' | 'leave'

type Refusal = { action: Pending; message: string }

export function HomeAccessSettings() {
    const { activeHome, clearPairing, switchHome } = useHomeSession()
    const { status, revokeCurrentAccessClient, leaveHome } = useController()
    const [confirming, setConfirming] = useState<Pending | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<Refusal | null>(null)

    if (!activeHome) return null
    const home = activeHome.name
    const live = isConnected(status)

    if (status.mode === 'offline') {
        if (confirming === 'remove') {
            return (
                <Confirmation
                    body={`This only clears ${home} from this phone. ${home} still trusts this phone until an Owner revokes it from the dashboard.`}
                    busy={busy}
                    busyTitle="Removing…"
                    confirmTitle="Remove this phone"
                    onCancel={() => setConfirming(null)}
                    onConfirm={() => clearPairing()}
                    title={`Remove this phone from ${home}?`}
                />
            )
        }
        return (
            <Notice
                description={`This phone can’t reach ${home} on the Home network or remotely. You can still clear ${home} from this phone.`}
                icon={ServerOff}
                title="Can’t reach the Controller"
                tone="warning"
            >
                <Button
                    onPress={() => setConfirming('remove')}
                    title="Remove this phone"
                    variant="destructive"
                />
            </Notice>
        )
    }

    async function run(action: Pending) {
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
            if (credentialRejected(cause)) {
                if (action === 'leave') {
                    await revokeCurrentAccessClient().catch(() => {})
                }
                clearPairing(`This phone was already removed from ${home}.`)
                return
            }
            setError({ action, message: describeRefusal(cause, home) })
            setBusy(false)
            setConfirming(null)
        }
    }

    if (confirming === 'remove') {
        return (
            <Confirmation
                body={`Only this phone loses access to ${home}. Your other phones and browsers keep working.`}
                busy={busy}
                busyTitle="Removing…"
                confirmTitle="Remove this phone"
                onCancel={() => setConfirming(null)}
                onConfirm={() => run('remove')}
                title={`Remove this phone from ${home}?`}
            />
        )
    }

    if (confirming === 'leave') {
        return (
            <Confirmation
                body={`Your Membership in ${home} ends. Every phone and browser you use with ${home} loses access, including this one.`}
                busy={busy}
                busyTitle="Leaving…"
                confirmTitle="Leave"
                onCancel={() => setConfirming(null)}
                onConfirm={() => run('leave')}
                title={`Leave ${home}?`}
            />
        )
    }

    return (
        <View className="gap-3">
            {live ? null : (
                <Text className="text-muted-foreground text-sm">
                    Connecting to {home}…
                </Text>
            )}
            <View className="flex-row">
                <Button
                    disabled={!live}
                    onPress={() => setConfirming('remove')}
                    title={`Remove this phone from ${home}`}
                    variant="outline"
                />
            </View>
            <View className="flex-row">
                <Button
                    disabled={!live}
                    onPress={() => setConfirming('leave')}
                    title={`Leave ${home}`}
                    variant="destructive"
                />
            </View>
            {error ? (
                <Notice
                    description={error.message}
                    title={
                        error.action === 'leave'
                            ? `Couldn’t leave ${home}`
                            : 'Couldn’t remove this phone'
                    }
                    tone="destructive"
                />
            ) : null}
        </View>
    )
}

function Confirmation({
    title,
    body,
    busy,
    busyTitle,
    confirmTitle,
    onCancel,
    onConfirm,
}: {
    title: string
    body: string
    busy: boolean
    busyTitle: string
    confirmTitle: string
    onCancel: () => void
    onConfirm: () => void
}) {
    return (
        <View className="gap-3">
            <View className="gap-1">
                <Text
                    accessibilityRole="header"
                    className="font-medium text-base"
                >
                    {title}
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {body}
                </Text>
            </View>
            <View className="flex-row gap-2">
                <Button
                    busy={busy}
                    disabled={busy}
                    onPress={onConfirm}
                    title={busy ? busyTitle : confirmTitle}
                    variant="destructive"
                />
                <Button
                    disabled={busy}
                    onPress={onCancel}
                    title="Cancel"
                    variant="ghost"
                />
            </View>
        </View>
    )
}

const REMOVED_CODES = new Set<string>([
    'unauthorized',
    'not_found',
    'inactive_membership',
    ...PAIR_AGAIN_ERROR_CODES,
])

function credentialRejected(cause: unknown): boolean {
    return cause instanceof ApiError && REMOVED_CODES.has(cause.code)
}

function describeRefusal(cause: unknown, home: string): string {
    if (cause instanceof ApiError && cause.code === 'last_owner') {
        return `You are the only Owner of ${home}, so you can’t leave it. Manage this Home’s Members from the dashboard instead.`
    }
    return errorMessage(cause, 'The Controller did not accept the request.')
}
