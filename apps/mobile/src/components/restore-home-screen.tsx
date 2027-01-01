import type {
    OwnedHomeRestoreResult,
    RecoveryKeyNeed,
    RestorableCloudBackup,
} from '@nemu/controller'
import { BACKUP_NEWER_RELEASE_ERROR_CODE } from '@nemu/protocol'
import { Archive, ChevronRight, TriangleAlert } from 'lucide-react-native'
import { styled } from 'nativewind'
import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import type { HomeRestore } from '~/components/home-session'
import { NativeToggle } from '~/components/native-toggle'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Input } from '~/components/ui/input'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage } from '~/lib/connection'

const StyledSafeAreaView = styled(SafeAreaView)

type Step =
    | { kind: 'listing' }
    | { kind: 'list'; backups: RestorableCloudBackup[] }
    | { kind: 'list-error'; message: string }
    | { kind: 'confirm'; backup: RestorableCloudBackup }
    | {
          kind: 'recovery-key'
          backup: RestorableCloudBackup
          reason: RecoveryKeyNeed
      }
    | { kind: 'restoring'; backup: RestorableCloudBackup; started: boolean }
    | { kind: 'restored'; backup: RestorableCloudBackup }
    | {
          kind: 'failed'
          backup: RestorableCloudBackup
          code: string
          message: string
          platformVersion?: string
      }

const RECOVERY_KEY_PROMPTS: Record<RecoveryKeyNeed, string> = {
    no_key: 'This phone doesn’t keep the key for this backup. Type the Home’s Recovery Key to unlock it.',
    invalid:
        'That isn’t a Recovery Key. It has 32 letters and numbers in groups of four.',
    wrong: 'That Recovery Key doesn’t open this backup. It may open backups made before the Recovery Key was replaced.',
}

export function RestoreHomeScreen(props: {
    controllerName: string
    restore: HomeRestore
    onBack: () => void
}) {
    const { controllerName, restore, onBack } = props
    const [step, setStep] = useState<Step>({ kind: 'listing' })
    const [round, setRound] = useState(0)

    useEffect(() => {
        void round
        let current = true
        restore.listBackups().then(
            (backups) => {
                if (current) setStep({ kind: 'list', backups })
            },
            (cause) => {
                if (current) {
                    setStep({
                        kind: 'list-error',
                        message: errorMessage(
                            cause,
                            'Nemu’s cloud gave no reason.'
                        ),
                    })
                }
            }
        )
        return () => {
            current = false
        }
    }, [restore, round])

    async function run(backup: RestorableCloudBackup, recoveryKey?: string) {
        setStep({ kind: 'restoring', backup, started: false })
        let result: OwnedHomeRestoreResult
        try {
            result = await restore.restore(backup, {
                ...(recoveryKey === undefined ? {} : { recoveryKey }),
                onStarted: () =>
                    setStep({ kind: 'restoring', backup, started: true }),
            })
        } catch (cause) {
            setStep({
                kind: 'failed',
                backup,
                code: codeOf(cause),
                message: errorMessage(
                    cause,
                    'The Controller did not restore the backup.'
                ),
            })
            return
        }
        if (result.state === 'restored') {
            setStep({ kind: 'restored', backup })
        } else if (result.state === 'recovery_key_needed') {
            setStep({ kind: 'recovery-key', backup, reason: result.reason })
        } else {
            setStep({
                kind: 'failed',
                backup,
                code: result.code,
                message: result.message,
                ...(result.platformVersion
                    ? { platformVersion: result.platformVersion }
                    : {}),
            })
        }
    }

    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 justify-between gap-6 p-8">
                <ScrollView
                    contentContainerClassName="gap-6"
                    keyboardShouldPersistTaps="handled"
                >
                    <View className="gap-1">
                        <Text className="text-muted-foreground text-sm">
                            {controllerName}
                        </Text>
                        <Text
                            accessibilityRole="header"
                            className="font-semibold text-3xl text-foreground"
                        >
                            {heading(step)}
                        </Text>
                    </View>
                    <Body
                        controllerName={controllerName}
                        onChoose={(backup) =>
                            setStep({ kind: 'confirm', backup })
                        }
                        onRestore={run}
                        openRestoredHome={restore.openRestoredHome}
                        step={step}
                    />
                </ScrollView>
                <View className="gap-3">
                    {step.kind === 'list-error' ? (
                        <Button
                            onPress={() => {
                                setStep({ kind: 'listing' })
                                setRound((n) => n + 1)
                            }}
                            size="lg"
                            title="Try again"
                            variant="outline"
                        />
                    ) : null}
                    {step.kind === 'failed' ? (
                        <Button
                            onPress={() =>
                                setStep({
                                    kind: 'confirm',
                                    backup: step.backup,
                                })
                            }
                            size="lg"
                            title="Try again"
                            variant="outline"
                        />
                    ) : null}
                    {step.kind !== 'restoring' && step.kind !== 'restored' ? (
                        <Button
                            onPress={onBack}
                            size="lg"
                            title={`Set up ${controllerName} instead`}
                            variant="ghost"
                        />
                    ) : null}
                </View>
            </StyledSafeAreaView>
        </View>
    )
}

function heading(step: Step): string {
    switch (step.kind) {
        case 'listing':
        case 'list':
        case 'list-error':
            return 'Restore a Home'
        case 'confirm':
        case 'recovery-key':
            return `Restore ${step.backup.homeName}`
        case 'restoring':
            return `Restoring ${step.backup.homeName}`
        case 'restored':
            return `${step.backup.homeName} is back`
        case 'failed':
            return `${step.backup.homeName} was not restored`
    }
}

function Body({
    step,
    controllerName,
    onChoose,
    onRestore,
    openRestoredHome,
}: {
    step: Step
    controllerName: string
    onChoose: (backup: RestorableCloudBackup) => void
    onRestore: (backup: RestorableCloudBackup, recoveryKey?: string) => void
    openRestoredHome: (backup: RestorableCloudBackup) => void
}) {
    switch (step.kind) {
        case 'listing':
            return (
                <View className="flex-row items-center gap-3">
                    <ActivityIndicator color={colors.primary} />
                    <Text className="text-muted-foreground text-sm">
                        Looking for your Cloud backups…
                    </Text>
                </View>
            )
        case 'list-error':
            return (
                <View accessibilityRole="alert">
                    <Empty
                        description={step.message}
                        icon={TriangleAlert}
                        title="Couldn’t list your Cloud backups"
                    />
                </View>
            )
        case 'list':
            return <BackupList backups={step.backups} onChoose={onChoose} />
        case 'confirm':
            return (
                <ConfirmRetired
                    backup={step.backup}
                    controllerName={controllerName}
                    onRestore={() => onRestore(step.backup)}
                />
            )
        case 'recovery-key':
            return (
                <RecoveryKeyEntry
                    backup={step.backup}
                    onRestore={(key) => onRestore(step.backup, key)}
                    reason={step.reason}
                />
            )
        case 'restoring':
            return (
                <View className="flex-row items-center gap-3">
                    <ActivityIndicator color={colors.primary} />
                    <Text
                        accessibilityLiveRegion="polite"
                        className="flex-1 text-muted-foreground text-sm leading-relaxed"
                    >
                        {step.started
                            ? `${controllerName} is restoring ${step.backup.homeName} and will restart. Keep this phone on the Home network.`
                            : `${controllerName} is downloading the backup…`}
                    </Text>
                </View>
            )
        case 'restored':
            return (
                <View className="gap-4">
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        {controllerName} now runs {step.backup.homeName}, with
                        its Devices, Rooms, Automations and Members.
                    </Text>
                    <Button
                        onPress={() => openRestoredHome(step.backup)}
                        size="lg"
                        title={`Open ${step.backup.homeName}`}
                    />
                </View>
            )
        case 'failed':
            return (
                <View className="gap-2">
                    <Notice
                        description={
                            step.code === BACKUP_NEWER_RELEASE_ERROR_CODE &&
                            step.platformVersion
                                ? `This backup was taken on Release ${step.platformVersion}, newer than ${controllerName} runs. Update ${controllerName} to that Release, then restore again.`
                                : `${controllerName} kept no Home from this backup, so you can set it up or try again.`
                        }
                        tone="destructive"
                    />
                    <Text className="text-muted-foreground text-xs">
                        {step.message}
                    </Text>
                </View>
            )
    }
}

function BackupList({
    backups,
    onChoose,
}: {
    backups: RestorableCloudBackup[]
    onChoose: (backup: RestorableCloudBackup) => void
}) {
    if (backups.length === 0) {
        return (
            <Empty
                description="To restore from a backup file, use Restore a Home on the dashboard."
                icon={Archive}
                title="No Cloud backups of Homes you own"
            />
        )
    }
    return (
        <View className="gap-3">
            <Text className="text-muted-foreground text-sm leading-relaxed">
                Choose the backup to restore. The newest is first.
            </Text>
            {backups.map((backup) => (
                <Pressable
                    accessibilityLabel={`${backup.homeName}, ${describe(backup)}`}
                    accessibilityRole="button"
                    className="flex-row items-center justify-between gap-4 rounded-sm border border-border bg-card p-4 active:bg-muted"
                    key={backup.backupId}
                    onPress={() => onChoose(backup)}
                >
                    <View className="min-w-0 flex-1 gap-1">
                        <Text
                            className="font-medium text-base text-foreground"
                            numberOfLines={1}
                        >
                            {backup.homeName}
                        </Text>
                        <Text className="text-muted-foreground text-sm">
                            {describe(backup)}
                        </Text>
                    </View>
                    <ChevronRight color={colors.mutedForeground} size={16} />
                </Pressable>
            ))}
        </View>
    )
}

function ConfirmRetired({
    backup,
    controllerName,
    onRestore,
}: {
    backup: RestorableCloudBackup
    controllerName: string
    onRestore: () => void
}) {
    const [retired, setRetired] = useState(false)
    return (
        <View className="gap-4">
            <Text className="text-muted-foreground text-sm">
                {describe(backup)}
            </Text>
            <Text className="text-sm leading-relaxed">
                Turn off the Controller {backup.homeName} ran on, for good.{' '}
                {controllerName} takes over {backup.homeName} and its identity,
                and the old Controller can’t connect again.
            </Text>
            <View className="flex-row items-center justify-between gap-4">
                <Text className="flex-1 text-sm">
                    The old Controller is turned off for good
                </Text>
                <NativeToggle
                    disabled={false}
                    label="The old Controller is turned off for good"
                    onValueChange={setRetired}
                    value={retired}
                />
            </View>
            <Button
                disabled={!retired}
                onPress={onRestore}
                size="lg"
                title={`Restore ${backup.homeName}`}
                variant="destructive"
            />
        </View>
    )
}

function RecoveryKeyEntry({
    backup,
    reason,
    onRestore,
}: {
    backup: RestorableCloudBackup
    reason: RecoveryKeyNeed
    onRestore: (recoveryKey: string) => void
}) {
    const [typed, setTyped] = useState('')
    return (
        <View className="gap-3">
            {reason === 'no_key' ? (
                <Text className="text-sm leading-relaxed">
                    {RECOVERY_KEY_PROMPTS[reason]}
                </Text>
            ) : (
                <Notice
                    description={RECOVERY_KEY_PROMPTS[reason]}
                    tone="destructive"
                />
            )}
            <Input
                accessibilityLabel="Recovery Key"
                autoCapitalize="characters"
                autoCorrect={false}
                onChangeText={setTyped}
                placeholder="XXXX-XXXX-XXXX-…"
                secureTextEntry={false}
                value={typed}
            />
            <Button
                disabled={typed.trim() === ''}
                onPress={() => onRestore(typed.trim())}
                size="lg"
                title="Restore with the Recovery Key"
            />
            <Text className="text-muted-foreground text-xs leading-relaxed">
                {backup.homeName}’s Recovery Key is the one Nemu showed when the
                Home was set up, or the newest one an Owner made since.
            </Text>
        </View>
    )
}

function describe(backup: RestorableCloudBackup): string {
    const when = new Date(backup.createdAt).toLocaleString()
    return `${when} · ${formatBytes(backup.bytes)} · Release ${backup.platformVersion}`
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    const units = ['KiB', 'MiB', 'GiB']
    let value = bytes / 1024
    let unit = 0
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
    }
    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`
}

function codeOf(cause: unknown): string {
    return typeof cause === 'object' &&
        cause !== null &&
        'code' in cause &&
        typeof cause.code === 'string'
        ? cause.code
        : 'restore_failed'
}
