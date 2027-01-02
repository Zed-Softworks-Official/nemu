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
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { cn } from '@nemu/ui/lib/utils'
import { CopyIcon, KeyRoundIcon, MailIcon, RefreshCwIcon } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
    type ReactNode,
    useCallback,
    useEffect,
    useMemo,
    useState,
} from 'react'
import { ConfirmButton } from '~/components/confirm-button'
import { ControllerNetworkSettings } from '~/components/controller-network-settings'
import { HomeTimeAndPlace } from '~/components/dashboard/home-time-and-place'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'
import { SettingsSection } from '~/components/dashboard/settings-section'
import { ConnectionIcon } from '~/components/header/connection'
import { TryAgain, UnreachableNotice } from '~/components/states'
import { UpdatesSettings } from '~/components/updates/updates-settings'
import { env } from '~/env'
import { dashboardKeyStore } from '~/lib/access-client-keys'
import {
    SETTINGS_SECTIONS,
    type SettingsSectionId,
    settingsSectionHref,
    useSettingsSection,
} from '~/lib/settings-sections'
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
    const section = useSettingsSection()
    const showsHousehold = section === 'people' || section === 'access-clients'
    const approvalRequests = useAccessClientApprovalDecisions()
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

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[12rem_minmax(0,1fr)] lg:gap-12">
                <SettingsNav
                    current={section}
                    waiting={approvalRequests.approvals.length}
                />

                <div className="flex min-w-0 max-w-2xl flex-col gap-6">
                    {offline ? (
                        <UnreachableNotice
                            description={unreachableDetail.controls}
                        />
                    ) : null}
                    {showsHousehold && loadError && connected ? (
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
                    {showsHousehold && isOwner && backupKeyRotated ? (
                        <Notice
                            description={BACKUP_KEY_CHANGED.description}
                            icon={KeyRoundIcon}
                            title={BACKUP_KEY_CHANGED.title}
                        />
                    ) : null}

                    <Pane shown={section === 'general'}>
                        <SettingsSection
                            description="The Nemu Controller this dashboard connects to."
                            title="Controller"
                        >
                            <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-y-4">
                                <dt className="text-muted-foreground">
                                    Controller name
                                </dt>
                                <dd className="mb-3 space-y-1 sm:mb-0">
                                    <p className="break-words">
                                        {controller?.name ?? 'Home'}
                                    </p>
                                    <p className="text-muted-foreground text-xs">
                                        Shown when you pair a phone or browser.
                                    </p>
                                </dd>
                                <dt className="text-muted-foreground">
                                    Controller ID
                                </dt>
                                <dd className="break-all font-mono">
                                    {controllerId ?? '—'}
                                </dd>
                            </dl>
                        </SettingsSection>
                        <HomeTimeAndPlace />
                    </Pane>

                    <Pane shown={section === 'updates'}>
                        <UpdatesSettings controllerId={controllerId} />
                    </Pane>

                    <Pane shown={section === 'network'}>
                        <SettingsSection
                            action={
                                offline ? null : (
                                    <Button
                                        onClick={() => void reprobe()}
                                        size="sm"
                                        variant="outline"
                                    >
                                        <RefreshCwIcon data-icon="inline-start" />
                                        Test connection
                                    </Button>
                                )
                            }
                            description="Nemu connects over your Home network first, and through the Relay when you are away."
                            title="Connection"
                        >
                            <div className="space-y-1">
                                <p className="flex items-center gap-2 font-medium text-sm">
                                    <ConnectionIcon mode={status.mode} />
                                    {connectionCopy[status.mode].label}
                                </p>
                                <p className="text-muted-foreground text-sm">
                                    {connectionCopy[status.mode].detail}
                                </p>
                            </div>
                        </SettingsSection>
                        <ControllerNetworkSettings />
                    </Pane>

                    <Pane shown={section === 'people'}>
                        <SettingsSection
                            description="Accounts that can sign in to this Home."
                            title="People"
                        >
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
                                <ul className="divide-y">
                                    {members.map((member) => (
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
                                            key={member.id}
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
                                    ))}
                                </ul>
                            )}
                            <FailureNotice failed={peopleError} />
                        </SettingsSection>
                        {isOwner ? (
                            <SettingsSection
                                description="They sign in with Google using this email and join from your Home network, on any phone or browser."
                                title="Invite someone to this Home"
                            >
                                <form
                                    className="space-y-2"
                                    noValidate
                                    onSubmit={(event) => {
                                        event.preventDefault()
                                        void handleInvite()
                                    }}
                                >
                                    <label
                                        className="block font-medium text-sm"
                                        htmlFor="invite-email"
                                    >
                                        Google account email
                                    </label>
                                    <div className="flex flex-col items-start gap-2 sm:flex-row">
                                        <Input
                                            id="invite-email"
                                            onChange={(e) =>
                                                setInviteEmail(e.target.value)
                                            }
                                            placeholder="family@gmail.com"
                                            type="email"
                                            value={inviteEmail}
                                        />
                                        <Button
                                            busy={busyInvite}
                                            disabled={
                                                busyInvite ||
                                                !connected ||
                                                !inviteEmail.trim()
                                            }
                                            type="submit"
                                            variant="outline"
                                        >
                                            {busyInvite
                                                ? 'Inviting…'
                                                : 'Send Invitation'}
                                        </Button>
                                    </div>
                                </form>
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
                            </SettingsSection>
                        ) : null}
                    </Pane>

                    <Pane shown={section === 'access-clients'}>
                        <ApprovalRequests
                            connected={connected}
                            members={members}
                            requests={approvalRequests}
                        />
                        <SettingsSection
                            description="Phones and browsers that can open this Home."
                            title="Access Clients"
                        >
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
                                <ul className="divide-y">
                                    {accessClients.map((client) => (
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
                                            key={client.id}
                                            name={client.label}
                                            onRevoke={() =>
                                                void handleRevoke(client.id)
                                            }
                                            stale={stale}
                                        />
                                    ))}
                                </ul>
                            )}
                            <FailureNotice failed={clientError} />
                        </SettingsSection>
                        <SettingsSection
                            description={THIS_BROWSER.description}
                            title={THIS_BROWSER.title}
                        >
                            <div className="flex flex-wrap gap-2">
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
                                    onConfirm={() =>
                                        void handleRemoveThisBrowser()
                                    }
                                    variant="outline"
                                >
                                    {THIS_BROWSER.remove}
                                </ConfirmButton>
                                <ConfirmButton
                                    busy={busyRemoving === 'leave'}
                                    confirmation={leaveHomeConfirmation(
                                        homeName
                                    )}
                                    disabled={
                                        busyRemoving !== null || !connected
                                    }
                                    onConfirm={() =>
                                        void handleLeave(setBrowserError)
                                    }
                                    variant="destructive"
                                >
                                    Leave {homeName}
                                </ConfirmButton>
                            </div>
                            {offline ? (
                                <p className="text-muted-foreground text-xs">
                                    {leavingNeedsController('browser')}
                                </p>
                            ) : null}
                            <FailureNotice failed={browserError} />
                        </SettingsSection>
                    </Pane>
                </div>
            </div>
        </Page>
    )
}

function SettingsNav({
    current,
    waiting,
}: {
    current: SettingsSectionId | null
    waiting: number
}) {
    return (
        <nav
            aria-label="Settings"
            className="flex flex-wrap gap-1 lg:flex-col lg:self-start"
        >
            {SETTINGS_SECTIONS.map(({ id, label }) => (
                <Link
                    aria-current={id === current ? 'page' : undefined}
                    className="flex h-9 items-center justify-between gap-2 rounded-sm px-3 text-muted-foreground text-sm outline-none transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring aria-[current=page]:bg-muted aria-[current=page]:text-foreground"
                    href={settingsSectionHref(id)}
                    key={id}
                    onNavigate={(event) => {
                        event.preventDefault()
                        if (id !== current) {
                            window.history.pushState(
                                null,
                                '',
                                settingsSectionHref(id)
                            )
                        }
                    }}
                    prefetch={false}
                >
                    {label}
                    {id === 'access-clients' && waiting > 0 ? (
                        <span className="text-foreground text-xs tabular-nums">
                            {waiting} waiting
                        </span>
                    ) : null}
                </Link>
            ))}
        </nav>
    )
}

function Pane({ shown, children }: { shown: boolean; children: ReactNode }) {
    return (
        <div
            className="divide-y *:py-8 *:first:pt-0 *:last:pb-0"
            hidden={!shown}
        >
            {children}
        </div>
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
    title,
    detail,
    stale = false,
    children,
}: {
    title: string
    detail: string
    stale?: boolean
    children: ReactNode
}) {
    return (
        <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0 flex-1 basis-56">
                <p
                    className={cn(
                        'break-words font-medium text-sm',
                        stale && 'text-muted-foreground'
                    )}
                >
                    {title}
                </p>
                <p className="break-words text-muted-foreground text-xs">
                    {detail}
                </p>
            </div>
            <div className="-ml-2.5 flex gap-2 empty:hidden">{children}</div>
        </li>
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
        <Row detail={detail} stale={stale} title={name}>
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

function ApprovalRequests({
    connected,
    members,
    requests,
}: {
    connected: boolean
    members: HouseholdMember[]
    requests: ReturnType<typeof useAccessClientApprovalDecisions>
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
    } = requests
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
        <SettingsSection
            description={approvalsCopy.description}
            title={approvalsCopy.title}
        >
            {approvals.length > 0 ? (
                <ul className="divide-y">
                    {approvals.map((approval) => (
                        <Row
                            detail={`${owner(approval)} · requested ${formatRequestedAt(approval.createdAt)}`}
                            key={approval.approvalId}
                            title={approval.label}
                        >
                            <Button
                                busy={running(approval, 'deny')}
                                disabled={busyApprovalId !== null}
                                onClick={() => void decide(approval, 'deny')}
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
                                onClick={() => void decide(approval, 'approve')}
                                size="sm"
                                variant="outline"
                            >
                                {running(approval, 'approve')
                                    ? 'Approving…'
                                    : 'Approve'}
                            </Button>
                        </Row>
                    ))}
                </ul>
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
        </SettingsSection>
    )
}
