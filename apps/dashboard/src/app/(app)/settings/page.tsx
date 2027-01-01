'use client'

import { useUser } from '@clerk/nextjs'
import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import {
    accessAlreadyRemoved,
    alreadyRemovedNotice,
    approvalsCopy,
    BACKUP_KEY_CHANGED,
    backupKeyChangedSinceSeen,
    clearRememberedControllerId,
    connectionCopy,
    failureTitle,
    formatRequestedAt,
    getRememberedControllerId,
    lastOwnerDetail,
    leaveHomeConfirmation,
    leavingNeedsController,
    removePersonConfirmation,
    removeThisAccessClientConfirmation,
    revokeAccessClientConfirmation,
    thisAccessClientCopy,
    unreachableDetail,
    useAccessClientApprovalDecisions,
    useController,
    webBackupKeySeenStore,
} from '@nemu/controller'
import {
    type AccessClient,
    type AccessClientApproval,
    ApiError,
    type HouseholdMember,
} from '@nemu/protocol'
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
import { Notice } from '@nemu/ui/components/notice'
import { Separator } from '@nemu/ui/components/separator'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { cn } from '@nemu/ui/lib/utils'
import {
    CopyIcon,
    KeyRoundIcon,
    LaptopIcon,
    type LucideIcon,
    MailIcon,
    RefreshCwIcon,
    UserIcon,
    UsersIcon,
} from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ConfirmButton } from '~/components/confirm-button'
import { ControllerNetworkCard } from '~/components/controller-network-card'
import { HomeTimeAndPlace } from '~/components/dashboard/home-time-and-place'
import { Page, PageColumns } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'
import { ConnectionBadge, ConnectionIcon } from '~/components/header/connection'
import { TryAgain, UnreachableNotice } from '~/components/states'
import { UpdatesCard } from '~/components/updates/updates-card'
import { env } from '~/env'
import { dashboardKeyStore } from '~/lib/access-client-keys'
import { setupNotice } from '~/lib/setup-notice'

const THIS_BROWSER = thisAccessClientCopy('browser')

type Failure = { title: string; detail?: string }

type Household = {
    members: HouseholdMember[]
    accessClients: AccessClient[]
}

const ROLE_LABELS: Record<HouseholdMember['role'], string> = {
    owner: 'Owner',
    member: 'Member',
}

function failure(title: string, cause: unknown): Failure {
    return {
        title,
        detail: cause instanceof Error ? cause.message : undefined,
    }
}

function leaveFailure(homeName: string, cause: unknown): Failure {
    const title = failureTitle.leaveHome(homeName)
    return cause instanceof ApiError && cause.code === 'last_owner'
        ? { title, detail: lastOwnerDetail(homeName) }
        : failure(title, cause)
}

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
        leaveHome,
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
    const homeName = controller?.name ?? 'this Home'
    const connected = status.mode === 'lan' || status.mode === 'relay'

    const [household, setHousehold] = useState<Household | null>(null)
    const [loadError, setLoadError] = useState<Error | null>(null)
    const [peopleError, setPeopleError] = useState<Failure | null>(null)
    const [clientError, setClientError] = useState<Failure | null>(null)
    const [browserError, setBrowserError] = useState<Failure | null>(null)
    const [backupKeyRotated, setBackupKeyRotated] = useState(false)
    const backupKeySeen = useMemo(() => webBackupKeySeenStore(), [])
    const [busyPerson, setBusyPerson] = useState<{
        id: string
        action: 'role' | 'remove'
    } | null>(null)
    const [busyClient, setBusyClient] = useState<string | null>(null)
    const [inviteEmail, setInviteEmail] = useState('')
    const [inviteHint, setInviteHint] = useState<string | null>(null)
    const [inviteError, setInviteError] = useState<string | null>(null)
    const [busyInvite, setBusyInvite] = useState(false)
    const [busyRemoving, setBusyRemoving] = useState<
        'browser' | 'leave' | null
    >(null)
    const [copied, setCopied] = useState(false)

    const members = household?.members ?? []
    const accessClients = household?.accessClients ?? []
    const stale = !connected || loadError !== null
    const offline = status.mode === 'offline'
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
        if (!connected) return
        try {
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
            setHousehold({
                members: nextMembers,
                accessClients: nextAccessClients,
            })
            if (keyChanged) setBackupKeyRotated(true)
            setLoadError(null)
        } catch (err) {
            setLoadError(err instanceof Error ? err : new Error(String(err)))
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
            setInviteError('This dashboard isn’t linked to a Controller yet.')
            return
        }
        setBusyInvite(true)
        setInviteError(null)
        try {
            await inviteMember(email)
            setInviteHint(email)
            await loadHousehold()
        } catch (err) {
            setInviteError(
                err instanceof Error
                    ? err.message
                    : 'The Controller gave no reason.'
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
        setBusyPerson({ id: member.id, action: 'remove' })
        setPeopleError(null)
        try {
            await removeMember(member.id)
            await loadHousehold()
        } catch (err) {
            setPeopleError(failure('Couldn’t remove this person', err))
        } finally {
            setBusyPerson(null)
        }
    }

    async function handleSetRole(
        member: HouseholdMember,
        role: HouseholdMember['role']
    ) {
        setBusyPerson({ id: member.id, action: 'role' })
        setPeopleError(null)
        try {
            await connection.setMemberRole(member.id, role)
            await loadHousehold()
        } catch (err) {
            setPeopleError(failure('Couldn’t change the role', err))
        } finally {
            setBusyPerson(null)
        }
    }

    async function handleRevoke(accessClientId: string) {
        setBusyClient(accessClientId)
        setClientError(null)
        try {
            await revokeAccessClient(accessClientId)
            await loadHousehold()
        } catch (err) {
            setClientError(failure('Couldn’t revoke this Access Client', err))
        } finally {
            setBusyClient(null)
        }
    }

    async function forgetHome(alreadyRemoved = false) {
        if (alreadyRemoved) {
            setupNotice.leave(alreadyRemovedNotice('browser', homeName))
        }
        if (controllerId) {
            await dashboardKeyStore.clear(controllerId).catch(() => {})
        }
        clearRememberedControllerId()
        router.replace('/setup')
    }

    async function handleRemoveThisBrowser() {
        setBusyRemoving('browser')
        setBrowserError(null)
        let alreadyRemoved = false
        try {
            if (!offline) await revokeCurrentAccessClient()
        } catch (err) {
            if (!accessAlreadyRemoved(err)) {
                setBrowserError(
                    failure(failureTitle.removeThisAccessClient('browser'), err)
                )
                setBusyRemoving(null)
                return
            }
            alreadyRemoved = true
        }
        await forgetHome(alreadyRemoved)
        setBusyRemoving(null)
    }

    async function handleLeave(report: (failed: Failure) => void) {
        setBusyRemoving('leave')
        setBrowserError(null)
        setPeopleError(null)
        let alreadyRemoved = false
        try {
            await leaveHome()
        } catch (err) {
            if (!accessAlreadyRemoved(err)) {
                report(leaveFailure(homeName, err))
                setBusyRemoving(null)
                return
            }
            await revokeCurrentAccessClient().catch(() => {})
            alreadyRemoved = true
        }
        await forgetHome(alreadyRemoved)
        setBusyRemoving(null)
    }

    return (
        <Page>
            <PageHeader
                description="Manage your Controller, who can open this Home, and this dashboard."
                title="Settings"
            />

            {offline ? (
                <UnreachableNotice description={unreachableDetail.controls} />
            ) : null}

            <PageColumns>
                <div className="space-y-4">
                    <Card>
                        <CardHeader>
                            <CardTitle>Controller</CardTitle>
                            <CardDescription>
                                The Nemu Controller this dashboard connects to.
                            </CardDescription>
                            <CardAction>
                                <ConnectionBadge />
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
                                    Shown when you pair a phone or browser.
                                </p>
                            </div>
                            <Separator />
                            <div>
                                <p className="text-muted-foreground text-xs">
                                    Controller ID
                                </p>
                                <p className="mt-1 break-all font-mono text-sm">
                                    {controllerId ?? '—'}
                                </p>
                            </div>
                        </CardContent>
                    </Card>

                    <UpdatesCard controllerId={controllerId} />

                    <ControllerNetworkCard />

                    {isOwner ? (
                        <Card>
                            <CardHeader>
                                <CardTitle>
                                    Invite someone to this Home
                                </CardTitle>
                                <CardDescription>
                                    They sign in with Google using this email
                                    and join from your Home network, on any
                                    phone or browser.
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-4">
                                <div className="flex items-start gap-3">
                                    <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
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
                                    <Notice
                                        action={
                                            <Button
                                                onClick={() =>
                                                    void copyInvite()
                                                }
                                                size="sm"
                                                variant="outline"
                                            >
                                                <CopyIcon data-icon="inline-start" />
                                                {copied
                                                    ? 'Copied'
                                                    : 'Copy instructions'}
                                            </Button>
                                        }
                                        description={
                                            <p className="whitespace-pre-wrap break-words">
                                                {inviteSteps}
                                            </p>
                                        }
                                        icon={MailIcon}
                                        title={`Invited ${inviteHint}`}
                                    />
                                ) : null}
                                {inviteError ? (
                                    <Notice
                                        description={inviteError}
                                        title="Couldn’t send the Invitation"
                                        tone="destructive"
                                    />
                                ) : null}
                            </CardContent>
                            <CardFooter className="border-t">
                                <Button
                                    busy={busyInvite}
                                    disabled={
                                        busyInvite ||
                                        !connected ||
                                        !inviteEmail.trim()
                                    }
                                    onClick={() => void handleInvite()}
                                    size="sm"
                                    variant="outline"
                                >
                                    {busyInvite
                                        ? 'Inviting…'
                                        : 'Send Invitation'}
                                </Button>
                            </CardFooter>
                        </Card>
                    ) : null}

                    <Card>
                        <CardHeader>
                            <CardTitle>Connection</CardTitle>
                            <CardDescription>
                                Nemu connects over your Home network first, and
                                through the Relay when you are away.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            <div className="flex items-start gap-3">
                                <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                                    <ConnectionIcon mode={status.mode} />
                                </div>
                                <div>
                                    <p className="font-medium text-sm">
                                        {connectionCopy[status.mode].label}
                                    </p>
                                    <p className="text-muted-foreground text-xs">
                                        {connectionCopy[status.mode].detail}
                                    </p>
                                </div>
                            </div>
                            {offline ? null : (
                                <>
                                    <Separator />
                                    <Button
                                        onClick={() => void reprobe()}
                                        size="sm"
                                        variant="outline"
                                    >
                                        <RefreshCwIcon data-icon="inline-start" />
                                        Test connection
                                    </Button>
                                </>
                            )}
                        </CardContent>
                    </Card>

                    <HomeTimeAndPlace />
                </div>

                <div className="space-y-4">
                    {loadError && connected ? (
                        <Notice
                            action={
                                <TryAgain
                                    onClick={() => void loadHousehold()}
                                />
                            }
                            description={loadError.message}
                            title={
                                household
                                    ? 'Couldn’t refresh the people and Access Clients'
                                    : 'Couldn’t load the people and Access Clients'
                            }
                            tone="destructive"
                        />
                    ) : null}
                    <Card>
                        <CardHeader>
                            <CardTitle>People</CardTitle>
                            <CardDescription>
                                Accounts that can sign in to this Home.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            {isOwner && backupKeyRotated ? (
                                <Notice
                                    description={BACKUP_KEY_CHANGED.description}
                                    icon={KeyRoundIcon}
                                    title={BACKUP_KEY_CHANGED.title}
                                />
                            ) : null}
                            {household && stale ? <LastKnown /> : null}
                            {members.length === 0 ? (
                                <NoRows
                                    empty="No people yet."
                                    loading={
                                        !household && !offline && !loadError
                                    }
                                    missing={
                                        household
                                            ? null
                                            : unreachableDetail.nothingLoaded(
                                                  'People'
                                              )
                                    }
                                    offline={offline}
                                />
                            ) : (
                                members.map((member, index) => (
                                    <div key={member.id}>
                                        {index > 0 ? (
                                            <Separator className="mb-4" />
                                        ) : null}
                                        <PersonRow
                                            busy={
                                                member.id === me?.id &&
                                                busyRemoving === 'leave'
                                                    ? 'remove'
                                                    : busyPerson?.id ===
                                                        member.id
                                                      ? busyPerson.action
                                                      : null
                                            }
                                            canChangeRole={
                                                isOwner &&
                                                member.status === 'active' &&
                                                (member.role === 'member' ||
                                                    ownerCount > 1)
                                            }
                                            canRemove={
                                                isOwner || member.id === me?.id
                                            }
                                            disabled={
                                                stale ||
                                                busyPerson !== null ||
                                                busyRemoving !== null
                                            }
                                            homeName={homeName}
                                            isMe={member.id === me?.id}
                                            member={member}
                                            onChangeRole={(role) =>
                                                void handleSetRole(member, role)
                                            }
                                            onRemove={() =>
                                                void (member.id === me?.id
                                                    ? handleLeave(
                                                          setPeopleError
                                                      )
                                                    : handleRemoveMember(
                                                          member
                                                      ))
                                            }
                                            stale={stale}
                                        />
                                    </div>
                                ))
                            )}
                            <FailureNotice failed={peopleError} />
                        </CardContent>
                    </Card>

                    <Card>
                        <CardHeader>
                            <CardTitle>Access Clients</CardTitle>
                            <CardDescription>
                                Phones and browsers that can open this Home.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            {household && stale ? <LastKnown /> : null}
                            {accessClients.length === 0 ? (
                                <NoRows
                                    empty="No Access Clients yet."
                                    loading={
                                        !household && !offline && !loadError
                                    }
                                    missing={
                                        household
                                            ? null
                                            : unreachableDetail.nothingLoaded(
                                                  'Access Clients'
                                              )
                                    }
                                    offline={offline}
                                />
                            ) : (
                                accessClients.map((client, index) => (
                                    <div key={client.id}>
                                        {index > 0 ? (
                                            <Separator className="mb-4" />
                                        ) : null}
                                        <ClientRow
                                            busy={busyClient === client.id}
                                            detail={accessClientDetail(
                                                client,
                                                members
                                            )}
                                            disabled={
                                                stale || busyClient !== null
                                            }
                                            homeName={homeName}
                                            name={client.label}
                                            onRevoke={() =>
                                                void handleRevoke(client.id)
                                            }
                                            stale={stale}
                                        />
                                    </div>
                                ))
                            )}
                            <FailureNotice failed={clientError} />
                        </CardContent>
                    </Card>

                    <ApprovalsCard connected={connected} members={members} />

                    <Card>
                        <CardHeader>
                            <CardTitle>{THIS_BROWSER.title}</CardTitle>
                            <CardDescription>
                                {THIS_BROWSER.description}
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="flex flex-col gap-2">
                            <ConfirmButton
                                busy={busyRemoving === 'browser'}
                                confirmation={removeThisAccessClientConfirmation(
                                    {
                                        accessClient: 'browser',
                                        home: homeName,
                                        reachable: !offline,
                                    }
                                )}
                                disabled={
                                    busyRemoving !== null ||
                                    status.mode === 'probing'
                                }
                                onConfirm={() => void handleRemoveThisBrowser()}
                                variant="outline"
                            >
                                {THIS_BROWSER.remove}
                            </ConfirmButton>
                            <ConfirmButton
                                busy={busyRemoving === 'leave'}
                                confirmation={leaveHomeConfirmation(homeName)}
                                disabled={busyRemoving !== null || !connected}
                                onConfirm={() =>
                                    void handleLeave(setBrowserError)
                                }
                                variant="destructive"
                            >
                                Leave {homeName}
                            </ConfirmButton>
                            {offline ? (
                                <p className="text-muted-foreground text-xs">
                                    {leavingNeedsController('browser')}
                                </p>
                            ) : null}
                            <FailureNotice failed={browserError} />
                        </CardContent>
                    </Card>
                </div>
            </PageColumns>
        </Page>
    )
}

function FailureNotice({ failed }: { failed: Failure | null }) {
    return failed ? (
        <Notice
            description={failed.detail}
            title={failed.title}
            tone="destructive"
        />
    ) : null
}

function LastKnown() {
    return <p className="text-muted-foreground text-xs">Last known</p>
}

function NoRows({
    loading,
    offline,
    missing,
    empty,
}: {
    loading: boolean
    offline: boolean
    missing: string | null
    empty: string
}) {
    if (loading) return <Skeleton className="h-9 w-full" />
    if (missing && !offline) return null
    return <p className="text-muted-foreground text-sm">{missing ?? empty}</p>
}

function accessClientDetail(
    client: AccessClient,
    members: HouseholdMember[]
): string {
    const owner = client.userId
        ? members.find((member) => member.userId === client.userId)
        : undefined
    const who = owner?.displayName || owner?.email || 'Unknown Account'
    const seen = client.lastSeenAt
        ? `Last active ${new Date(client.lastSeenAt).toLocaleString()}`
        : `Paired ${new Date(client.createdAt).toLocaleString()}`
    return `${who} · ${seen}`
}

function Row({
    icon: Icon,
    title,
    detail,
    stale = false,
    children,
}: {
    icon: LucideIcon
    title: string
    detail: string
    stale?: boolean
    children: React.ReactNode
}) {
    return (
        <div className="flex items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                <Icon className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
                <p
                    className={cn(
                        'truncate font-medium text-sm',
                        stale && 'text-muted-foreground'
                    )}
                >
                    {title}
                </p>
                <p className="truncate text-muted-foreground text-xs">
                    {detail}
                </p>
            </div>
            {children}
        </div>
    )
}

function PersonRow({
    member,
    busy,
    disabled,
    stale,
    canChangeRole,
    canRemove,
    homeName,
    isMe,
    onChangeRole,
    onRemove,
}: {
    member: HouseholdMember
    busy: 'role' | 'remove' | null
    disabled: boolean
    stale: boolean
    canChangeRole: boolean
    canRemove: boolean
    homeName: string
    isMe: boolean
    onChangeRole: (role: HouseholdMember['role']) => void
    onRemove: () => void
}) {
    const name = member.displayName || member.email
    const confirmation = isMe
        ? leaveHomeConfirmation(homeName)
        : removePersonConfirmation({
              name,
              home: homeName,
              status: member.status === 'pending' ? 'pending' : 'active',
          })
    return (
        <Row
            detail={`${member.email} · ${ROLE_LABELS[member.role]}${
                member.status === 'pending' ? ' · Pending' : ''
            }`}
            icon={UserIcon}
            stale={stale}
            title={name}
        >
            {canChangeRole ? (
                <Button
                    aria-label={
                        member.role === 'owner'
                            ? `Make ${name} a Member`
                            : `Make ${name} an Owner`
                    }
                    busy={busy === 'role'}
                    disabled={disabled}
                    onClick={() =>
                        onChangeRole(
                            member.role === 'owner' ? 'member' : 'owner'
                        )
                    }
                    size="sm"
                    variant="ghost"
                >
                    {busy === 'role'
                        ? 'Saving…'
                        : member.role === 'owner'
                          ? 'Make Member'
                          : 'Make Owner'}
                </Button>
            ) : null}
            {canRemove ? (
                <ConfirmButton
                    busy={busy === 'remove'}
                    confirmation={confirmation}
                    disabled={disabled}
                    onConfirm={onRemove}
                    variant="ghost"
                >
                    {confirmation.action}
                </ConfirmButton>
            ) : null}
        </Row>
    )
}

function ClientRow({
    name,
    detail,
    homeName,
    busy,
    disabled,
    stale,
    onRevoke,
}: {
    name: string
    detail: string
    homeName: string
    busy: boolean
    disabled: boolean
    stale: boolean
    onRevoke: () => void
}) {
    return (
        <Row detail={detail} icon={LaptopIcon} stale={stale} title={name}>
            <ConfirmButton
                busy={busy}
                confirmation={revokeAccessClientConfirmation({
                    name,
                    home: homeName,
                })}
                disabled={disabled}
                onConfirm={onRevoke}
                variant="ghost"
            >
                Revoke
            </ConfirmButton>
        </Row>
    )
}

function ApprovalsCard({
    connected,
    members,
}: {
    connected: boolean
    members: HouseholdMember[]
}) {
    const {
        approvals,
        loaded,
        error,
        refresh,
        busyApprovalId,
        busyDecision,
        decideError,
        decide,
    } = useAccessClientApprovalDecisions()
    const running = (
        approval: AccessClientApproval,
        decision: typeof busyDecision
    ) => busyApprovalId === approval.approvalId && busyDecision === decision

    const owner = (approval: AccessClientApproval) => {
        const member = members.find(
            (m) => m.email.toLowerCase() === approval.email.toLowerCase()
        )
        return member?.displayName || approval.email
    }

    return (
        <Card>
            <CardHeader>
                <CardTitle>{approvalsCopy.title}</CardTitle>
                <CardDescription>{approvalsCopy.description}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                {approvals.length > 0 ? (
                    approvals.map((approval, index) => (
                        <div key={approval.approvalId}>
                            {index > 0 ? <Separator className="mb-4" /> : null}
                            <Row
                                detail={`${owner(approval)} · requested ${formatRequestedAt(approval.createdAt)}`}
                                icon={LaptopIcon}
                                title={approval.label}
                            >
                                <Button
                                    busy={running(approval, 'deny')}
                                    disabled={busyApprovalId !== null}
                                    onClick={() =>
                                        void decide(approval, 'deny')
                                    }
                                    size="sm"
                                    variant="ghost"
                                >
                                    {running(approval, 'deny')
                                        ? 'Denying…'
                                        : 'Deny'}
                                </Button>
                                <Button
                                    busy={running(approval, 'approve')}
                                    disabled={busyApprovalId !== null}
                                    onClick={() =>
                                        void decide(approval, 'approve')
                                    }
                                    size="sm"
                                    variant="outline"
                                >
                                    {running(approval, 'approve')
                                        ? 'Approving…'
                                        : 'Approve'}
                                </Button>
                            </Row>
                        </div>
                    ))
                ) : error && connected ? null : connected && !loaded ? (
                    <Skeleton className="h-9 w-full" />
                ) : (
                    <p className="text-muted-foreground text-sm">
                        {connected
                            ? approvalsCopy.empty
                            : approvalsCopy.unreachable}
                    </p>
                )}
                {error && connected ? (
                    <Notice
                        action={<TryAgain onClick={refresh} />}
                        description={`${error.message} Nemu keeps trying.`}
                        title={failureTitle.loadApprovals}
                        tone="destructive"
                    />
                ) : null}
                {decideError ? (
                    <Notice
                        description={decideError}
                        title={failureTitle.answerApproval}
                        tone="destructive"
                    />
                ) : null}
            </CardContent>
        </Card>
    )
}
