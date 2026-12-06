'use client'

import { useUser } from '@clerk/nextjs'
import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import {
    backupKeyChangedSinceSeen,
    clearRememberedControllerId,
    discardLegacyClientTokens,
    formatRequestedAt,
    getRememberedControllerId,
    OLD_FILES_KEEP_OLD_KEY,
    useAccessClientApprovalDecisions,
    useController,
    webBackupKeySeenStore,
} from '@nemu/controller'
import {
    lastUpdateCopy,
    rollbackReasonCopy,
} from '@nemu/controller/update-copy'
import type {
    AccessClient,
    AccessClientApproval,
    HouseholdMember,
    LocalReleaseStatus,
    ReleaseChannel,
    UpdateResult,
} from '@nemu/protocol'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogMedia,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@nemu/ui/components/alert-dialog'
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardAction,
    CardContent,
    CardDescription,
    CardFooter,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Separator } from '@nemu/ui/components/separator'
import {
    CopyIcon,
    LaptopIcon,
    RadioTowerIcon,
    RotateCwIcon,
    TriangleAlertIcon,
    UsersIcon,
} from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { HomeTimeAndPlace } from '~/components/dashboard/home-time-and-place'
import { PageHeader } from '~/components/dashboard/page-header'
import { env } from '~/env'
import { dashboardKeyStore } from '~/lib/access-client-keys'
import { currentPath, handOffToOtherDashboard } from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'

type ReleaseReadState =
    | { kind: 'idle' }
    | { kind: 'reading' }
    | { kind: 'checking' }
    | { kind: 'current' }
    | { kind: 'newer'; platformVersion?: string }
    | { kind: 'error'; message: string }

const UPDATE_NOT_STARTED = 'The Controller did not start the update'
const ROLLBACK_NOT_STARTED = 'The Controller did not start the rollback'

export default function SettingsPage() {
    const router = useRouter()
    const { user } = useUser()
    const {
        connection,
        status,
        reprobe,
        getMembers,
        inviteMember,
        removeMember,
        listAccessClients,
        revokeAccessClient,
        revokeCurrentAccessClient,
        getReleaseStatus,
        installRelease,
        rollbackRelease,
        switchReleaseChannel,
    } = useController()
    const { isAuthenticated } = useConvexAuth()
    const controllers = useQuery(
        api.controllers.listMine,
        isAuthenticated ? {} : 'skip'
    )

    const controllerId =
        getRememberedControllerId() ?? controllers?.[0]?.controllerId ?? null
    const controller = controllers?.find(
        (listed) => listed.controllerId === controllerId
    )
    const connected = status.mode === 'lan' || status.mode === 'relay'

    const [members, setMembers] = useState<HouseholdMember[]>([])
    const [accessClients, setAccessClients] = useState<AccessClient[]>([])
    const [householdError, setHouseholdError] = useState<string | null>(null)
    /**
     * The Backup key rotated since this browser last looked: an Owner
     * stopped being one (ADR-0050), here or on another device.
     */
    const [backupKeyRotated, setBackupKeyRotated] = useState(false)
    const backupKeySeen = useMemo(() => webBackupKeySeenStore(), [])
    const [busyRole, setBusyRole] = useState<string | null>(null)
    const [inviteEmail, setInviteEmail] = useState('')
    const [inviteHint, setInviteHint] = useState<string | null>(null)
    const [inviteError, setInviteError] = useState<string | null>(null)
    const [busyInvite, setBusyInvite] = useState(false)
    const [busyRemoving, setBusyRemoving] = useState(false)
    const [copied, setCopied] = useState(false)
    const [platformVersion, setPlatformVersion] = useState<string | null>(null)
    const [releaseChannel, setReleaseChannel] = useState<string | null>(null)
    const [lastUpdateResult, setLastUpdateResult] =
        useState<UpdateResult | null>(null)
    const [updateState, setUpdateState] = useState<ReleaseReadState>({
        kind: 'idle',
    })
    const [busyInstall, setBusyInstall] = useState(false)
    const [installError, setInstallError] = useState<string | null>(null)
    const [rollbackSnapshotAvailable, setRollbackSnapshotAvailable] =
        useState(false)
    const [rollbackStuck, setRollbackStuck] = useState(false)
    const [busyRollback, setBusyRollback] = useState(false)
    const [rollbackError, setRollbackError] = useState<string | null>(null)
    const [busyChannel, setBusyChannel] = useState(false)
    const [channelError, setChannelError] = useState<string | null>(null)
    const latestReleaseRead = useRef(0)

    const myEmail = user?.primaryEmailAddress?.emailAddress?.toLowerCase()
    const me = members.find(
        (member) =>
            member.userId === user?.id || member.email.toLowerCase() === myEmail
    )
    const isOwner = me?.role === 'owner'
    const ownerCount = members.filter(
        (member) => member.role === 'owner' && member.status === 'active'
    ).length

    const loadHousehold = useCallback(async () => {
        if (!connected) {
            setMembers([])
            setAccessClients([])
            return
        }
        try {
            // Pairing bootstraps the first Owner, so a paired Home always
            // has Members here.
            const [nextMembers, nextAccessClients, keyChanged] =
                await Promise.all([
                    getMembers(),
                    listAccessClients(),
                    status.controllerId
                        ? backupKeyChangedSinceSeen({
                              connection,
                              controllerId: status.controllerId,
                              store: backupKeySeen,
                          })
                        : false,
                ])
            setMembers(nextMembers)
            setAccessClients(nextAccessClients)
            if (keyChanged) setBackupKeyRotated(true)
            setHouseholdError(null)
        } catch (err) {
            setHouseholdError(
                err instanceof Error ? err.message : 'Failed to load household'
            )
        }
    }, [
        connected,
        connection,
        status.controllerId,
        getMembers,
        listAccessClients,
    ])

    useEffect(() => {
        void loadHousehold()
    }, [loadHousehold])

    // Every active Membership can read the installed Release; only Owners
    // see the update actions (NEM-95). The local part shows first; the
    // newer Release waits for the channel manifest. The latest read wins.
    const readRelease = useCallback(async () => {
        if (!connected) return
        const read = ++latestReleaseRead.current
        const latest = () => read === latestReleaseRead.current
        const showLocal = (local: LocalReleaseStatus) => {
            setPlatformVersion(local.platformVersion)
            setReleaseChannel(local.channel)
            setLastUpdateResult(local.lastUpdateResult ?? null)
            setRollbackSnapshotAvailable(local.rollbackSnapshotAvailable)
            setRollbackStuck(local.rollbackStuck)
        }
        setUpdateState({ kind: 'reading' })
        try {
            const report = await getReleaseStatus({
                onLocalStatus: (local) => {
                    if (!latest()) return
                    showLocal(local)
                    setUpdateState({ kind: 'checking' })
                },
            })
            if (!latest()) return
            showLocal(report)
            setUpdateState(
                report.newerReleaseAvailable
                    ? {
                          kind: 'newer',
                          platformVersion:
                              report.availableRelease?.platformVersion,
                      }
                    : { kind: 'current' }
            )
        } catch (err) {
            if (!latest()) return
            setPlatformVersion(null)
            setReleaseChannel(null)
            setLastUpdateResult(null)
            setRollbackSnapshotAvailable(false)
            setRollbackStuck(false)
            setUpdateState({
                kind: 'error',
                message:
                    err instanceof Error
                        ? err.message
                        : 'Failed to read the installed Release',
            })
        }
    }, [connected, getReleaseStatus])

    useEffect(() => {
        void readRelease()
    }, [readRelease])

    async function handleInstall() {
        setBusyInstall(true)
        setInstallError(null)
        try {
            const { started } = await installRelease(
                updateState.kind === 'newer'
                    ? updateState.platformVersion
                    : undefined
            )
            if (!started) setInstallError(UPDATE_NOT_STARTED)
        } catch (err) {
            setInstallError(
                err instanceof Error
                    ? err.message
                    : 'Could not install the Release'
            )
        } finally {
            setBusyInstall(false)
        }
    }

    async function handleRollback() {
        setBusyRollback(true)
        setRollbackError(null)
        try {
            const { started } = await rollbackRelease()
            if (!started) setRollbackError(ROLLBACK_NOT_STARTED)
        } catch (err) {
            setRollbackError(
                err instanceof Error
                    ? err.message
                    : 'Could not roll back the Release'
            )
        } finally {
            setBusyRollback(false)
        }
    }

    async function handleSwitchChannel(channel: ReleaseChannel) {
        setBusyChannel(true)
        setChannelError(null)
        try {
            await switchReleaseChannel(channel)
            if (channel !== DASHBOARD_CHANNEL && controllerId) {
                handOffToOtherDashboard(controllerId, currentPath())
                void readRelease()
                return
            }
            await readRelease()
        } catch (err) {
            setChannelError(
                err instanceof Error
                    ? err.message
                    : 'Could not switch the Release channel'
            )
        } finally {
            setBusyChannel(false)
        }
    }

    const inviteSteps = useMemo(() => {
        if (!inviteEmail.trim()) return ''
        const email = inviteEmail.trim().toLowerCase()
        return [
            `Sign in with Google at ${env.NEXT_PUBLIC_DASHBOARD_URL}/sign-in`,
            `Use this Google account: ${email}`,
        ].join('\n')
    }, [inviteEmail])

    async function handleInvite() {
        const email = inviteEmail.trim().toLowerCase()
        if (!email.includes('@')) {
            setInviteError('Enter the Google account email to invite.')
            return
        }
        if (!controllerId) {
            setInviteError('Controller is not linked yet.')
            return
        }
        setBusyInvite(true)
        setInviteError(null)
        try {
            // The Controller publishes the signed Invitation to Nemu cloud.
            await inviteMember(email)
            setInviteHint(email)
            await loadHousehold()
        } catch (err) {
            setInviteError(
                err instanceof Error ? err.message : 'Could not send invite'
            )
        } finally {
            setBusyInvite(false)
        }
    }

    async function copyInvite() {
        if (!inviteSteps) return
        await navigator.clipboard.writeText(inviteSteps)
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
    }

    async function handleRemoveMember(member: HouseholdMember) {
        if (!controllerId) return
        try {
            // Removing a Member ends its Membership, and revoking a pending
            // one revokes the Invitation; the Controller publishes both.
            await removeMember(member.id)
            // An Owner leaving makes the next Backup key generation.
            if (member.role === 'owner' && member.status === 'active') {
                setBackupKeyRotated(true)
            }
            await loadHousehold()
        } catch (err) {
            setHouseholdError(
                err instanceof Error ? err.message : 'Failed to remove person'
            )
        }
    }

    async function handleSetRole(
        member: HouseholdMember,
        role: HouseholdMember['role']
    ) {
        setBusyRole(member.id)
        try {
            await connection.setMemberRole(member.id, role)
            // Demoting an Owner makes the next Backup key generation.
            if (member.role === 'owner' && role === 'member') {
                setBackupKeyRotated(true)
            }
            await loadHousehold()
        } catch (err) {
            setHouseholdError(
                err instanceof Error ? err.message : 'Failed to change role'
            )
        } finally {
            setBusyRole(null)
        }
    }

    async function handleRevoke(accessClientId: string) {
        try {
            await revokeAccessClient(accessClientId)
            // So does revoking an Owner's Access Client.
            const owner = accessClients.find(
                (client) => client.id === accessClientId
            )?.userId
            if (
                members.some(
                    (member) =>
                        member.role === 'owner' &&
                        member.userId !== null &&
                        member.userId === owner
                )
            ) {
                setBackupKeyRotated(true)
            }
            await loadHousehold()
        } catch (err) {
            setHouseholdError(
                err instanceof Error ? err.message : 'Failed to revoke device'
            )
        }
    }

    /** Drops this browser's keys and Home on this browser only. */
    async function clearThisBrowser() {
        if (controllerId) {
            await dashboardKeyStore.clear(controllerId).catch(() => {})
        }
        discardLegacyClientTokens()
        clearRememberedControllerId()
    }

    async function handleRemoveThisDashboard() {
        setBusyRemoving(true)
        try {
            if (connected) {
                try {
                    await revokeCurrentAccessClient()
                } catch {
                    // Local credentials still need to be cleared.
                }
            }
            await clearThisBrowser()
            router.replace('/setup')
        } catch (err) {
            setHouseholdError(
                err instanceof Error
                    ? err.message
                    : 'Failed to remove this dashboard'
            )
        } finally {
            setBusyRemoving(false)
        }
    }

    async function handleLeave() {
        if (!me) {
            await handleRemoveThisDashboard()
            return
        }
        setBusyRemoving(true)
        try {
            await handleRemoveMember(me)
            await clearThisBrowser()
            router.replace('/setup')
        } finally {
            setBusyRemoving(false)
        }
    }

    return (
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-8">
            <PageHeader
                description="Manage your controller, household access, and dashboard preferences."
                title="Settings"
            />

            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(16rem,0.55fr)]">
                <div className="space-y-5">
                    <Card>
                        <CardHeader>
                            <CardTitle>Controller</CardTitle>
                            <CardDescription>
                                The Nemu controller this dashboard connects to.
                            </CardDescription>
                            <CardAction>
                                <Badge variant="soft">{status.label}</Badge>
                            </CardAction>
                        </CardHeader>
                        <CardContent className="space-y-5">
                            <div className="grid gap-2">
                                <label
                                    className="font-medium text-sm"
                                    htmlFor="controller-name"
                                >
                                    Controller name
                                </label>
                                <Input
                                    id="controller-name"
                                    readOnly
                                    value={controller?.name ?? 'Home'}
                                />
                                <p className="text-muted-foreground text-xs">
                                    Shown when pairing a new dashboard.
                                </p>
                            </div>
                            <Separator />
                            <div className="grid gap-4 sm:grid-cols-2">
                                <div className="sm:col-span-2">
                                    <p className="text-muted-foreground text-xs">
                                        Controller ID
                                    </p>
                                    <p className="mt-1 break-all font-mono text-sm">
                                        {controllerId ?? '—'}
                                    </p>
                                </div>
                                <div>
                                    <p className="text-muted-foreground text-xs">
                                        Platform version
                                    </p>
                                    <p className="mt-1 font-mono text-sm">
                                        {platformVersion ?? '—'}
                                    </p>
                                </div>
                                <div>
                                    <p className="text-muted-foreground text-xs">
                                        Release channel
                                    </p>
                                    <p className="mt-1 text-sm">
                                        {releaseChannelLabel(releaseChannel)}
                                    </p>
                                </div>
                                <div className="sm:col-span-2">
                                    <p className="text-muted-foreground text-xs">
                                        Last update
                                    </p>
                                    <p className="mt-1 text-sm">
                                        {lastUpdateResult
                                            ? lastUpdateCopy(lastUpdateResult)
                                            : '—'}
                                    </p>
                                    {isOwner &&
                                    lastUpdateResult?.outcome ===
                                        'rolledBack' &&
                                    lastUpdateResult.reason ? (
                                        <p className="text-muted-foreground text-xs">
                                            {
                                                rollbackReasonCopy[
                                                    lastUpdateResult.reason
                                                ]
                                            }
                                        </p>
                                    ) : null}
                                </div>
                            </div>
                            {isOwner && connected ? (
                                <>
                                    <Separator />
                                    <CoreUpdatesBlock
                                        busyChannel={busyChannel}
                                        busyInstall={busyInstall}
                                        busyRollback={busyRollback}
                                        canInstall={
                                            (updateState.kind === 'newer' ||
                                                busyInstall) &&
                                            !rollbackStuck
                                        }
                                        canRefresh={
                                            updateState.kind !== 'reading' &&
                                            updateState.kind !== 'checking' &&
                                            !busyInstall &&
                                            !busyRollback &&
                                            !busyChannel
                                        }
                                        canRollback={
                                            (rollbackSnapshotAvailable ||
                                                rollbackStuck) &&
                                            !busyInstall &&
                                            !busyChannel
                                        }
                                        channel={releaseChannel}
                                        channelError={channelError}
                                        installError={installError}
                                        onInstall={() => void handleInstall()}
                                        onRefresh={() => void readRelease()}
                                        onRollback={() => void handleRollback()}
                                        onSwitchChannel={(channel) =>
                                            void handleSwitchChannel(channel)
                                        }
                                        rollbackError={rollbackError}
                                        rollbackStuck={rollbackStuck}
                                        state={updateState}
                                    />
                                </>
                            ) : null}
                        </CardContent>
                    </Card>

                    {isOwner ? (
                        <Card>
                            <CardHeader>
                                <CardTitle>
                                    Invite someone to this home
                                </CardTitle>
                                <CardDescription>
                                    They sign in with Google using this email
                                    and join from your Home network, on any of
                                    their devices.
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-4">
                                <div className="flex items-start gap-3">
                                    <div className="mt-0.5 flex size-8 items-center justify-center rounded-sm bg-primary/10 text-primary">
                                        <UsersIcon className="size-4" />
                                    </div>
                                    <p className="text-muted-foreground text-sm">
                                        Works from home or away. Invite the
                                        Google account they will actually use.
                                    </p>
                                </div>
                                <div className="grid gap-2">
                                    <label
                                        className="font-medium text-sm"
                                        htmlFor="invite-email"
                                    >
                                        Google account email
                                    </label>
                                    <Input
                                        id="invite-email"
                                        onChange={(e) =>
                                            setInviteEmail(e.target.value)
                                        }
                                        placeholder="family@gmail.com"
                                        type="email"
                                        value={inviteEmail}
                                    />
                                </div>
                                {inviteHint ? (
                                    <div className="space-y-3 rounded-sm border border-border/80 bg-muted/30 p-4">
                                        <p className="font-medium text-sm">
                                            Invited {inviteHint}
                                        </p>
                                        <pre className="whitespace-pre-wrap text-muted-foreground text-xs">
                                            {inviteSteps}
                                        </pre>
                                        <Button
                                            onClick={() => void copyInvite()}
                                            size="sm"
                                            variant="outline"
                                        >
                                            <CopyIcon data-icon="inline-start" />
                                            {copied
                                                ? 'Copied'
                                                : 'Copy instructions'}
                                        </Button>
                                    </div>
                                ) : null}
                                {inviteError ? (
                                    <p className="text-destructive text-sm">
                                        {inviteError}
                                    </p>
                                ) : null}
                            </CardContent>
                            <CardFooter className="border-t">
                                <Button
                                    disabled={
                                        busyInvite ||
                                        !connected ||
                                        !inviteEmail.trim()
                                    }
                                    onClick={() => void handleInvite()}
                                    size="sm"
                                >
                                    {busyInvite ? 'Inviting…' : 'Send invite'}
                                </Button>
                            </CardFooter>
                        </Card>
                    ) : null}

                    <Card>
                        <CardHeader>
                            <CardTitle>Connection</CardTitle>
                            <CardDescription>
                                Nemu prefers your private LAN and falls back to
                                the relay when you are away.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            <div className="flex items-start gap-3">
                                <div className="mt-0.5 flex size-8 items-center justify-center rounded-sm bg-primary/10 text-primary">
                                    <RadioTowerIcon className="size-4" />
                                </div>
                                <div>
                                    <p className="font-medium text-sm">
                                        {status.label}
                                    </p>
                                    <p className="text-muted-foreground text-xs">
                                        {status.mode === 'lan'
                                            ? 'Device traffic stays on your home network.'
                                            : status.mode === 'relay'
                                              ? 'Commands pass through the ephemeral Convex relay.'
                                              : 'Waiting for a reachable controller.'}
                                    </p>
                                </div>
                            </div>
                            <Separator />
                            <Button
                                onClick={() => void reprobe()}
                                size="sm"
                                variant="outline"
                            >
                                <RotateCwIcon data-icon="inline-start" />
                                Test connection
                            </Button>
                        </CardContent>
                    </Card>

                    <HomeTimeAndPlace />
                </div>

                <div className="space-y-5">
                    <Card>
                        <CardHeader>
                            <CardTitle>People</CardTitle>
                            <CardDescription>
                                Accounts that can sign in to this home.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            {isOwner && backupKeyRotated ? (
                                <p className="rounded-sm border border-border/80 bg-muted/30 p-3 text-xs">
                                    The Home’s Backup key changed, so new
                                    backups use the new key.{' '}
                                    {OLD_FILES_KEEP_OLD_KEY}
                                </p>
                            ) : null}
                            {members.length === 0 ? (
                                <p className="text-muted-foreground text-sm">
                                    {connected
                                        ? 'No household members yet.'
                                        : 'Connect to the controller to manage people.'}
                                </p>
                            ) : (
                                members.map((member, index) => (
                                    <div key={member.id}>
                                        {index > 0 ? (
                                            <Separator className="mb-4" />
                                        ) : null}
                                        <PersonRow
                                            busy={busyRole === member.id}
                                            canChangeRole={
                                                isOwner &&
                                                member.status === 'active' &&
                                                // The last Owner stays one.
                                                (member.role === 'member' ||
                                                    ownerCount > 1)
                                            }
                                            canRemove={
                                                isOwner || member.id === me?.id
                                            }
                                            member={member}
                                            onChangeRole={(role) =>
                                                void handleSetRole(member, role)
                                            }
                                            onRemove={() =>
                                                void handleRemoveMember(member)
                                            }
                                        />
                                    </div>
                                ))
                            )}
                        </CardContent>
                    </Card>

                    <Card>
                        <CardHeader>
                            <CardTitle>Devices</CardTitle>
                            <CardDescription>
                                Browser sessions trusted by your controller.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            {accessClients.length === 0 ? (
                                <p className="text-muted-foreground text-sm">
                                    {connected
                                        ? 'No paired devices found.'
                                        : 'Connect to the controller to manage devices.'}
                                </p>
                            ) : (
                                accessClients.map((client, index) => (
                                    <div key={client.id}>
                                        {index > 0 ? (
                                            <Separator className="mb-4" />
                                        ) : null}
                                        <ClientRow
                                            detail={deviceDetail(
                                                client,
                                                members
                                            )}
                                            name={client.label}
                                            onRevoke={() =>
                                                void handleRevoke(client.id)
                                            }
                                        />
                                    </div>
                                ))
                            )}
                            {householdError ? (
                                <p className="text-destructive text-sm">
                                    {householdError}
                                </p>
                            ) : null}
                        </CardContent>
                    </Card>

                    <ApprovalsCard connected={connected} members={members} />

                    <Card>
                        <CardHeader>
                            <CardTitle>This dashboard</CardTitle>
                            <CardDescription>
                                Remove only this browser, or leave the
                                household.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="flex flex-col gap-2">
                            <Button
                                disabled={busyRemoving}
                                onClick={() => void handleRemoveThisDashboard()}
                                size="sm"
                                variant="outline"
                            >
                                {busyRemoving
                                    ? 'Working…'
                                    : 'Remove this dashboard'}
                            </Button>
                            <Button
                                disabled={busyRemoving}
                                onClick={() => void handleLeave()}
                                size="sm"
                                variant="destructive"
                            >
                                Leave this home
                            </Button>
                        </CardContent>
                    </Card>
                </div>
            </div>
        </div>
    )
}

function releaseChannelLabel(channel: string | null): string {
    if (channel === 'stable') return 'Stable'
    if (channel === 'canary') return 'Canary'
    if (!channel) return '—'
    return channel
}

function updateStatusCopy(state: ReleaseReadState): string {
    switch (state.kind) {
        case 'idle':
        case 'reading':
            return 'Reading the installed Release…'
        case 'checking':
            return 'Checking for a newer Release…'
        case 'current':
            return 'No newer Release is available.'
        case 'newer':
            return 'A newer Release is available.'
        case 'error':
            return state.message
    }
}

function CoreUpdatesBlock({
    state,
    canRefresh,
    onRefresh,
    canInstall,
    busyInstall,
    installError,
    onInstall,
    canRollback,
    busyRollback,
    rollbackError,
    rollbackStuck,
    onRollback,
    channel,
    busyChannel,
    channelError,
    onSwitchChannel,
}: {
    state: ReleaseReadState
    canRefresh: boolean
    onRefresh: () => void
    canInstall: boolean
    busyInstall: boolean
    installError: string | null
    onInstall: () => void
    canRollback: boolean
    busyRollback: boolean
    rollbackError: string | null
    rollbackStuck: boolean
    onRollback: () => void
    channel: string | null
    busyChannel: boolean
    channelError: string | null
    onSwitchChannel: (channel: ReleaseChannel) => void
}) {
    const busy = busyInstall || busyRollback || busyChannel
    const destructive =
        state.kind === 'error' ||
        installError !== null ||
        rollbackError !== null ||
        channelError !== null ||
        rollbackStuck
    const statusCopy = rollbackStuck
        ? 'Rollback is stuck. The previous Release stays in Maintenance mode until it is healthy.'
        : (channelError ??
          rollbackError ??
          installError ??
          updateStatusCopy(state))
    return (
        <div className="space-y-3">
            <div className="flex items-start justify-between gap-3">
                <div>
                    <p className="font-medium text-sm">Release</p>
                    <p
                        className={
                            destructive
                                ? 'text-destructive text-xs'
                                : 'text-muted-foreground text-xs'
                        }
                    >
                        {statusCopy}
                    </p>
                    {rollbackStuck && rollbackError ? (
                        <p className="text-destructive text-xs">
                            {rollbackError}
                        </p>
                    ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap justify-end gap-2">
                    <Button
                        aria-pressed={channel === 'stable'}
                        disabled={busy || channel !== 'canary'}
                        onClick={() => onSwitchChannel('stable')}
                        size="sm"
                        variant={channel === 'stable' ? 'secondary' : 'outline'}
                    >
                        Stable
                    </Button>
                    <AlertDialog>
                        <AlertDialogTrigger asChild>
                            <Button
                                aria-pressed={channel === 'canary'}
                                disabled={busy || channel !== 'stable'}
                                size="sm"
                                variant={
                                    channel === 'canary'
                                        ? 'secondary'
                                        : 'outline'
                                }
                            >
                                Canary
                            </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                            <AlertDialogHeader>
                                <AlertDialogMedia>
                                    <TriangleAlertIcon />
                                </AlertDialogMedia>
                                <AlertDialogTitle>
                                    Switch to the Canary channel?
                                </AlertDialogTitle>
                                <AlertDialogDescription>
                                    Canary is the development channel, and its
                                    Releases may break things in this Home.
                                    Switching may install the latest Canary
                                    Release right away, and switching back to
                                    Stable does not undo it. Stay on Stable for
                                    a Home people rely on.
                                </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                                <AlertDialogCancel>Cancel</AlertDialogCancel>
                                <AlertDialogAction
                                    onClick={() => onSwitchChannel('canary')}
                                    variant="destructive"
                                >
                                    Switch to Canary
                                </AlertDialogAction>
                            </AlertDialogFooter>
                        </AlertDialogContent>
                    </AlertDialog>
                    {canRollback ? (
                        <Button
                            disabled={busyRollback || busyChannel}
                            onClick={onRollback}
                            size="sm"
                            variant="outline"
                        >
                            {busyRollback
                                ? rollbackStuck
                                    ? 'Retrying…'
                                    : 'Rolling back…'
                                : rollbackStuck
                                  ? 'Retry rollback'
                                  : 'Roll back'}
                        </Button>
                    ) : null}
                    {canInstall ? (
                        <Button disabled={busy} onClick={onInstall} size="sm">
                            {busyInstall ? 'Installing…' : 'Install'}
                        </Button>
                    ) : null}
                    {canRefresh ? (
                        <Button onClick={onRefresh} size="sm" variant="outline">
                            <RotateCwIcon data-icon="inline-start" />
                            Check
                        </Button>
                    ) : null}
                </div>
            </div>
        </div>
    )
}

function deviceDetail(
    client: AccessClient,
    members: HouseholdMember[]
): string {
    const owner = client.userId
        ? members.find((member) => member.userId === client.userId)
        : undefined
    const who = owner?.displayName || owner?.email || 'Unknown device'
    const seen = client.lastSeenAt
        ? `Last active ${new Date(client.lastSeenAt).toLocaleString()}`
        : `Paired ${new Date(client.createdAt).toLocaleString()}`
    return `${who} · ${seen}`
}

function PersonRow({
    member,
    busy,
    canChangeRole,
    canRemove,
    onChangeRole,
    onRemove,
}: {
    member: HouseholdMember
    busy: boolean
    canChangeRole: boolean
    canRemove: boolean
    onChangeRole: (role: HouseholdMember['role']) => void
    onRemove: () => void
}) {
    const name = member.displayName || member.email
    return (
        <div className="flex items-center gap-3">
            <div className="flex size-8 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                <UsersIcon className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-sm">{name}</p>
                <p className="truncate text-muted-foreground text-xs">
                    {member.email} · {member.role}
                    {member.status === 'pending' ? ' · pending' : ''}
                </p>
            </div>
            {canChangeRole ? (
                <Button
                    aria-label={
                        member.role === 'owner'
                            ? `Make ${name} a Member`
                            : `Make ${name} an Owner`
                    }
                    disabled={busy}
                    onClick={() =>
                        onChangeRole(
                            member.role === 'owner' ? 'member' : 'owner'
                        )
                    }
                    size="sm"
                    variant="ghost"
                >
                    {member.role === 'owner' ? 'Make Member' : 'Make Owner'}
                </Button>
            ) : null}
            {canRemove ? (
                <Button onClick={onRemove} size="sm" variant="ghost">
                    Remove
                </Button>
            ) : null}
        </div>
    )
}

function ClientRow({
    name,
    detail,
    onRevoke,
}: {
    name: string
    detail: string
    onRevoke: () => void
}) {
    return (
        <div className="flex items-center gap-3">
            <div className="flex size-8 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                <LaptopIcon className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-sm">{name}</p>
                <p className="truncate text-muted-foreground text-xs">
                    {detail}
                </p>
            </div>
            <Button onClick={onRevoke} size="sm" variant="ghost">
                Revoke
            </Button>
        </div>
    )
}

/**
 * Pending Access Client approval requests (ADR-0039): a Member's new phone
 * or browser waits here for one tap. Over LAN or Relay; an Owner sees every
 * Membership's requests.
 */
function ApprovalsCard({
    connected,
    members,
}: {
    connected: boolean
    members: HouseholdMember[]
}) {
    const { approvals, error, busyApprovalId, decideError, decide } =
        useAccessClientApprovalDecisions()

    const owner = (approval: AccessClientApproval) => {
        const member = members.find(
            (m) => m.email.toLowerCase() === approval.email.toLowerCase()
        )
        return member?.displayName || approval.email
    }

    return (
        <Card>
            <CardHeader>
                <CardTitle>Approval requests</CardTitle>
                <CardDescription>
                    New phones and browsers wait here until someone in the Home
                    approves them. Requests expire after 5 minutes.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                {approvals.length === 0 ? (
                    <p className="text-muted-foreground text-sm">
                        {connected
                            ? 'No devices are waiting for approval.'
                            : 'Connect to the controller to see approval requests.'}
                    </p>
                ) : (
                    approvals.map((approval, index) => (
                        <div key={approval.approvalId}>
                            {index > 0 ? <Separator className="mb-4" /> : null}
                            <div className="flex items-center gap-3">
                                <div className="flex size-8 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                                    <LaptopIcon className="size-4" />
                                </div>
                                <div className="min-w-0 flex-1">
                                    <p className="truncate font-medium text-sm">
                                        {approval.label}
                                    </p>
                                    <p className="truncate text-muted-foreground text-xs">
                                        {owner(approval)} · requested{' '}
                                        {formatRequestedAt(approval.createdAt)}
                                    </p>
                                </div>
                                <Button
                                    disabled={busyApprovalId !== null}
                                    onClick={() =>
                                        void decide(approval, 'deny')
                                    }
                                    size="sm"
                                    variant="ghost"
                                >
                                    Deny
                                </Button>
                                <Button
                                    disabled={busyApprovalId !== null}
                                    onClick={() =>
                                        void decide(approval, 'approve')
                                    }
                                    size="sm"
                                >
                                    Approve
                                </Button>
                            </div>
                        </div>
                    ))
                )}
                {decideError || error ? (
                    <p className="text-destructive text-sm">
                        {decideError ?? error?.message}
                    </p>
                ) : null}
            </CardContent>
        </Card>
    )
}
