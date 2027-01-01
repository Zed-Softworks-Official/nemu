'use client'

import { useUser } from '@clerk/nextjs'
import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import {
    backupKeyChangedSinceSeen,
    clearRememberedControllerId,
    formatRequestedAt,
    getRememberedControllerId,
    OLD_FILES_KEEP_OLD_KEY,
    useAccessClientApprovalDecisions,
    useController,
    webBackupKeySeenStore,
} from '@nemu/controller'
import type {
    AccessClient,
    AccessClientApproval,
    HouseholdMember,
} from '@nemu/protocol'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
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
import { Notice } from '@nemu/ui/components/notice'
import { Separator } from '@nemu/ui/components/separator'
import {
    CopyIcon,
    KeyRoundIcon,
    LaptopIcon,
    LoaderCircleIcon,
    MailIcon,
    RadioTowerIcon,
    RefreshCwIcon,
    UsersIcon,
} from 'lucide-react'
import { useRouter } from 'next/navigation'
import {
    type ComponentProps,
    useCallback,
    useEffect,
    useMemo,
    useState,
} from 'react'
import { HomeTimeAndPlace } from '~/components/dashboard/home-time-and-place'
import { Page, PageColumns } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'
import { UpdatesCard } from '~/components/updates/updates-card'
import { env } from '~/env'
import { dashboardKeyStore } from '~/lib/access-client-keys'

type HouseholdError = { title: string; detail?: string }

const ROLE_LABELS: Record<HouseholdMember['role'], string> = {
    owner: 'Owner',
    member: 'Member',
}

const CONNECTION_BADGE = {
    lan: 'soft',
    relay: 'outline',
    probing: 'outline',
    offline: 'warning-soft',
} as const

const CONNECTION_DETAIL = {
    lan: 'Device traffic stays on your Home network.',
    relay: 'Commands pass through the Relay, encrypted end to end.',
    probing: 'Looking for the Controller…',
    offline: 'The Controller can’t be reached.',
} as const

function householdFailure(title: string, cause: unknown): HouseholdError {
    return {
        title,
        detail: cause instanceof Error ? cause.message : undefined,
    }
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

    const [members, setMembers] = useState<HouseholdMember[]>([])
    const [accessClients, setAccessClients] = useState<AccessClient[]>([])
    const [householdError, setHouseholdError] = useState<HouseholdError | null>(
        null
    )
    const [backupKeyRotated, setBackupKeyRotated] = useState(false)
    const backupKeySeen = useMemo(() => webBackupKeySeenStore(), [])
    const [busyRole, setBusyRole] = useState<string | null>(null)
    const [inviteEmail, setInviteEmail] = useState('')
    const [inviteHint, setInviteHint] = useState<string | null>(null)
    const [inviteError, setInviteError] = useState<string | null>(null)
    const [busyInvite, setBusyInvite] = useState(false)
    const [busyRemoving, setBusyRemoving] = useState<
        'dashboard' | 'leave' | null
    >(null)
    const [copied, setCopied] = useState(false)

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
                householdFailure(
                    'Couldn’t load the people and Access Clients',
                    err
                )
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
                    : 'Couldn’t send the Invitation.'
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
            await removeMember(member.id)
            await loadHousehold()
        } catch (err) {
            setHouseholdError(
                householdFailure('Couldn’t remove this person', err)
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
            await loadHousehold()
        } catch (err) {
            setHouseholdError(householdFailure('Couldn’t change the role', err))
        } finally {
            setBusyRole(null)
        }
    }

    async function handleRevoke(accessClientId: string) {
        try {
            await revokeAccessClient(accessClientId)
            await loadHousehold()
        } catch (err) {
            setHouseholdError(
                householdFailure('Couldn’t revoke this Access Client', err)
            )
        }
    }

    async function clearThisBrowser() {
        if (controllerId) {
            await dashboardKeyStore.clear(controllerId).catch(() => {})
        }
        clearRememberedControllerId()
    }

    async function handleRemoveThisDashboard() {
        setBusyRemoving('dashboard')
        try {
            if (connected) {
                try {
                    await revokeCurrentAccessClient()
                } catch {}
            }
            await clearThisBrowser()
            router.replace('/setup')
        } catch (err) {
            setHouseholdError(
                householdFailure('Couldn’t remove this dashboard', err)
            )
        } finally {
            setBusyRemoving(null)
        }
    }

    async function handleLeave() {
        if (!me) return
        setBusyRemoving('leave')
        try {
            await removeMember(me.id)
            await clearThisBrowser()
            router.replace('/setup')
        } catch (err) {
            setHouseholdError(
                householdFailure(`Couldn’t leave ${homeName}`, err)
            )
        } finally {
            setBusyRemoving(null)
        }
    }

    return (
        <Page>
            <PageHeader
                description="Manage your Controller, who can open this Home, and this dashboard."
                title="Settings"
            />

            <PageColumns>
                <div className="space-y-4">
                    <Card>
                        <CardHeader>
                            <CardTitle>Controller</CardTitle>
                            <CardDescription>
                                The Nemu Controller this dashboard connects to.
                            </CardDescription>
                            <CardAction>
                                <Badge variant={CONNECTION_BADGE[status.mode]}>
                                    {status.label}
                                </Badge>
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
                                    <p
                                        className="text-destructive text-sm"
                                        role="alert"
                                    >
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
                                    {busyInvite ? (
                                        <LoaderCircleIcon
                                            className="animate-spin"
                                            data-icon="inline-start"
                                        />
                                    ) : null}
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
                                    <RadioTowerIcon className="size-4" />
                                </div>
                                <div>
                                    <p className="font-medium text-sm">
                                        {status.label}
                                    </p>
                                    <p className="text-muted-foreground text-xs">
                                        {CONNECTION_DETAIL[status.mode]}
                                    </p>
                                </div>
                            </div>
                            <Separator />
                            <Button
                                onClick={() => void reprobe()}
                                size="sm"
                                variant="outline"
                            >
                                <RefreshCwIcon data-icon="inline-start" />
                                Test connection
                            </Button>
                        </CardContent>
                    </Card>

                    <HomeTimeAndPlace />
                </div>

                <div className="space-y-4">
                    {householdError ? (
                        <Notice
                            description={householdError.detail}
                            title={householdError.title}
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
                                    description={`New backups use the new key. ${OLD_FILES_KEEP_OLD_KEY}`}
                                    icon={KeyRoundIcon}
                                    title="The Home’s Backup key changed"
                                />
                            ) : null}
                            {members.length === 0 ? (
                                <p className="text-muted-foreground text-sm">
                                    {connected
                                        ? 'No people yet.'
                                        : 'Connect to the Controller to manage people.'}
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
                                                (member.role === 'member' ||
                                                    ownerCount > 1)
                                            }
                                            canRemove={
                                                isOwner || member.id === me?.id
                                            }
                                            homeName={homeName}
                                            isMe={member.id === me?.id}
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
                            <CardTitle>Access Clients</CardTitle>
                            <CardDescription>
                                Phones and browsers that can open this Home.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            {accessClients.length === 0 ? (
                                <p className="text-muted-foreground text-sm">
                                    {connected
                                        ? 'No Access Clients yet.'
                                        : 'Connect to the Controller to manage Access Clients.'}
                                </p>
                            ) : (
                                accessClients.map((client, index) => (
                                    <div key={client.id}>
                                        {index > 0 ? (
                                            <Separator className="mb-4" />
                                        ) : null}
                                        <ClientRow
                                            detail={accessClientDetail(
                                                client,
                                                members
                                            )}
                                            homeName={homeName}
                                            name={client.label}
                                            onRevoke={() =>
                                                void handleRevoke(client.id)
                                            }
                                        />
                                    </div>
                                ))
                            )}
                        </CardContent>
                    </Card>

                    <ApprovalsCard connected={connected} members={members} />

                    <Card>
                        <CardHeader>
                            <CardTitle>This dashboard</CardTitle>
                            <CardDescription>
                                Remove only this browser, or leave the Home.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="flex flex-col gap-2">
                            <ConfirmButton
                                action="Remove"
                                body={
                                    connected
                                        ? `Only this browser loses access to ${homeName}. Your other phones and browsers keep working.`
                                        : `The Controller can’t be reached, so this only clears ${homeName} from this browser. ${homeName} still trusts this browser until someone revokes it.`
                                }
                                disabled={busyRemoving !== null}
                                onConfirm={() =>
                                    void handleRemoveThisDashboard()
                                }
                                title={`Remove this dashboard from ${homeName}?`}
                                variant="outline"
                            >
                                {busyRemoving === 'dashboard' ? (
                                    <>
                                        <LoaderCircleIcon
                                            className="animate-spin"
                                            data-icon="inline-start"
                                        />
                                        Removing…
                                    </>
                                ) : (
                                    'Remove this dashboard'
                                )}
                            </ConfirmButton>
                            <ConfirmButton
                                action="Leave"
                                body={leaveBody(homeName)}
                                disabled={busyRemoving !== null || !me}
                                onConfirm={() => void handleLeave()}
                                title={`Leave ${homeName}?`}
                                variant="destructive"
                            >
                                {busyRemoving === 'leave' ? (
                                    <>
                                        <LoaderCircleIcon
                                            className="animate-spin"
                                            data-icon="inline-start"
                                        />
                                        Leaving…
                                    </>
                                ) : (
                                    'Leave this Home'
                                )}
                            </ConfirmButton>
                            {connected ? null : (
                                <p className="text-muted-foreground text-xs">
                                    Connect to the Controller to leave this
                                    Home.
                                </p>
                            )}
                        </CardContent>
                    </Card>
                </div>
            </PageColumns>
        </Page>
    )
}

function leaveBody(homeName: string): string {
    return `Your Membership in ${homeName} ends. Every phone and browser you use with ${homeName} loses access, including this one.`
}

function ConfirmButton({
    title,
    body,
    action,
    onConfirm,
    ...props
}: Omit<ComponentProps<typeof Button>, 'title' | 'onClick'> & {
    title: string
    body: string
    action: string
    onConfirm: () => void
}) {
    return (
        <AlertDialog>
            <AlertDialogTrigger asChild>
                <Button size="sm" {...props} />
            </AlertDialogTrigger>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle className="break-words">
                        {title}
                    </AlertDialogTitle>
                    <AlertDialogDescription>{body}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                        onClick={onConfirm}
                        variant="destructive"
                    >
                        {action}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    )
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

function PersonRow({
    member,
    busy,
    canChangeRole,
    canRemove,
    homeName,
    isMe,
    onChangeRole,
    onRemove,
}: {
    member: HouseholdMember
    busy: boolean
    canChangeRole: boolean
    canRemove: boolean
    homeName: string
    isMe: boolean
    onChangeRole: (role: HouseholdMember['role']) => void
    onRemove: () => void
}) {
    const name = member.displayName || member.email
    const removal = isMe
        ? {
              title: `Remove yourself from ${homeName}?`,
              body: leaveBody(homeName),
          }
        : {
              title: `Remove ${name} from ${homeName}?`,
              body:
                  member.status === 'pending'
                      ? 'Their Invitation ends, so they can’t join unless an Owner invites them again.'
                      : `Their Membership in ${homeName} ends. Every phone and browser they use with ${homeName} loses access.`,
          }
    return (
        <div className="flex items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                <UsersIcon className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-sm">{name}</p>
                <p className="truncate text-muted-foreground text-xs">
                    {member.email} · {ROLE_LABELS[member.role]}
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
                <ConfirmButton
                    action="Remove"
                    onConfirm={onRemove}
                    variant="ghost"
                    {...removal}
                >
                    Remove
                </ConfirmButton>
            ) : null}
        </div>
    )
}

function ClientRow({
    name,
    detail,
    homeName,
    onRevoke,
}: {
    name: string
    detail: string
    homeName: string
    onRevoke: () => void
}) {
    return (
        <div className="flex items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                <LaptopIcon className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-sm">{name}</p>
                <p className="truncate text-muted-foreground text-xs">
                    {detail}
                </p>
            </div>
            <ConfirmButton
                action="Revoke"
                body={`It loses access to ${homeName}, and has to be paired again before it can come back.`}
                onConfirm={onRevoke}
                title={`Revoke ${name}?`}
                variant="ghost"
            >
                Revoke
            </ConfirmButton>
        </div>
    )
}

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
                    A phone or browser on the Home network pairs without
                    approval. Other requests wait here until someone in the Home
                    approves them. Requests expire after 5 minutes.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                {approvals.length === 0 ? (
                    <p className="text-muted-foreground text-sm">
                        {connected
                            ? 'No phones or browsers are waiting for approval.'
                            : 'Connect to the Controller to see approval requests.'}
                    </p>
                ) : (
                    approvals.map((approval, index) => (
                        <div key={approval.approvalId}>
                            {index > 0 ? <Separator className="mb-4" /> : null}
                            <div className="flex items-center gap-3">
                                <div className="flex size-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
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
                                    variant="outline"
                                >
                                    Approve
                                </Button>
                            </div>
                        </div>
                    ))
                )}
                {decideError || error ? (
                    <p className="text-destructive text-sm" role="alert">
                        {decideError ?? error?.message}
                    </p>
                ) : null}
            </CardContent>
        </Card>
    )
}
