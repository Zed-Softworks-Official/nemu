import { failureTitle, useController } from '@nemu/controller'
import {
    INSTALL_CONFIRMATION,
    installOsReleaseRefusalCopy,
    waitingUpdates,
} from '@nemu/controller/update-copy'
import { useUpdates } from '@nemu/controller/updates'
import type { LocalReleaseStatus, UpdateStatusResponse } from '@nemu/protocol'
import { CircleCheck, Lock } from 'lucide-react-native'
import { useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import {
    ControllerSheet,
    SheetSection,
    useControllerSheet,
} from '~/components/controller-sheet'
import { useHomeControl } from '~/components/home-control'
import { useInstallAccepted } from '~/components/install-accepted'
import { useLastKnownRole } from '~/components/membership-role'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage } from '~/lib/connection'

const NOT_STARTED = 'The Controller did not start the update'

type Offer = {
    whatsNew: { title: string; notes: string } | null
    install: () => Promise<{ started: boolean }>
    refusalCopy: (cause: unknown) => string | null
}

export function UpdateSheet({ onClose }: { onClose: () => void }) {
    const { live } = useHomeControl()
    const { read, refresh } = useUpdates()
    const role = useLastKnownRole()
    const installed =
        read.kind === 'checking' || read.kind === 'read' ? read.installed : null
    const offer = useOffer(
        installed,
        read.kind === 'read' ? read.installed : null
    )
    if (role === 'owner' && installed && offer) {
        return (
            <ControllerSheet onClose={onClose} {...INSTALL_CONFIRMATION}>
                <Confirmation
                    maintenanceMode={installed.maintenanceMode}
                    offer={offer}
                    onAccepted={onClose}
                />
            </ControllerSheet>
        )
    }
    return (
        <ControllerSheet
            missing={
                role === 'member' || installed
                    ? undefined
                    : 'The update’s details'
            }
            onClose={onClose}
            title="Install update"
        >
            {role === 'member' ? (
                <Empty
                    description="Ask an Owner of this Home to install it."
                    icon={Lock}
                    title="Only an Owner can install an update"
                />
            ) : role === 'owner' && read.kind === 'read' ? (
                <Empty icon={CircleCheck} title="There’s nothing to install" />
            ) : !live ? null : read.kind === 'error' ? (
                <Empty
                    description={errorMessage(
                        read.error,
                        'The Controller gave no reason.'
                    )}
                    failed
                    title={failureTitle.checkForUpdates}
                >
                    <RetryButton onRetry={refresh} />
                </Empty>
            ) : (
                <View className="flex-row items-center gap-3">
                    <ActivityIndicator color={colors.primary} />
                    <Text className="text-muted-foreground text-sm">
                        Checking for updates…
                    </Text>
                </View>
            )}
        </ControllerSheet>
    )
}

function useOffer(
    installed: LocalReleaseStatus | null,
    checked: UpdateStatusResponse | null
): Offer | null {
    const { installRelease, installOsRelease } = useController()
    if (!installed) return null
    switch (waitingUpdates(installed, checked).install) {
        case 'release': {
            const version = checked?.availableRelease?.platformVersion
            return {
                whatsNew: whatsNewIn(
                    `Release ${version}`,
                    checked?.availableRelease?.releaseNotes
                ),
                install: () => installRelease(version),
                refusalCopy: () => null,
            }
        }
        case 'osRelease': {
            const osRelease = installed.os?.osRelease
            return {
                whatsNew:
                    osRelease?.result === 'available'
                        ? whatsNewIn(
                              `Nemu OS ${osRelease.osVersion}`,
                              osRelease.releaseNotes
                          )
                        : null,
                install: installOsRelease,
                refusalCopy: installOsReleaseRefusalCopy,
            }
        }
        case null:
            return null
    }
}

function whatsNewIn(
    name: string,
    releaseNotes: string | null | undefined
): Offer['whatsNew'] {
    const notes = releaseNotes?.trim()
    return notes ? { title: `What’s new in ${name}`, notes } : null
}

function Confirmation({
    offer,
    maintenanceMode,
    onAccepted,
}: {
    offer: Offer
    maintenanceMode: boolean
    onAccepted: () => void
}) {
    const { reachable } = useControllerSheet()
    const { accept } = useInstallAccepted()
    const [starting, setStarting] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const busy = starting || maintenanceMode

    async function install() {
        if (!reachable || busy) return
        setStarting(true)
        setError(null)
        try {
            const { started } = await offer.install()
            if (!started) throw new Error(NOT_STARTED)
            accept()
            onAccepted()
        } catch (cause) {
            setError(
                offer.refusalCopy(cause) ?? errorMessage(cause, NOT_STARTED)
            )
            setStarting(false)
        }
    }

    return (
        <View className="gap-6">
            {offer.whatsNew ? (
                <SheetSection title={offer.whatsNew.title}>
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        {offer.whatsNew.notes}
                    </Text>
                </SheetSection>
            ) : null}
            <Button
                busy={starting}
                disabled={!reachable || busy}
                onPress={install}
                title={starting ? 'Starting…' : 'Install now'}
            />
            {error ? (
                <Notice
                    description={error}
                    title={failureTitle.startUpdate}
                    tone="destructive"
                />
            ) : null}
        </View>
    )
}
