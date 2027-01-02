'use client'

import { isUnreachable, useController } from '@nemu/controller'
import { Button } from '@nemu/ui/components/button'
import { Card, CardContent } from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { CopyIcon, MailIcon } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'
import {
    OwnersOnly,
    UnreachableEmpty,
    UnreachableNotice,
} from '~/components/states'
import { env } from '~/env'
import { INVITE_LABEL, settingsSectionHref } from '~/lib/settings-sections'
import { useLastKnownSession } from '~/lib/use-last-known'
import { useConnected } from '~/lib/use-on-reconnect'

export function InvitePerson() {
    const { status } = useController()
    const session = useLastKnownSession()
    return (
        <Page>
            <PageHeader
                back={{ href: settingsSectionHref('people'), label: 'People' }}
                description="They sign in with Google using this email and join from your Home network, on any phone or browser."
                title={INVITE_LABEL}
            />
            {session?.role === 'owner' ? (
                <InviteForm />
            ) : session ? (
                <OwnersOnly
                    description="Ask an Owner of this Home to invite them."
                    title="Invitations are for the Home’s Owners"
                />
            ) : isUnreachable(status) ? (
                <UnreachableEmpty what="Invitations" />
            ) : (
                <Skeleton className="h-40 w-full max-w-2xl" />
            )}
        </Page>
    )
}

function InviteForm() {
    const { inviteMember, status } = useController()
    const connected = useConnected()
    const emailId = useId()
    const [email, setEmail] = useState('')
    const [inviting, setInviting] = useState(false)
    const [invited, setInvited] = useState<string | null>(null)
    const [error, setError] = useState<string | null>(null)

    async function invite(event: FormEvent) {
        event.preventDefault()
        const address = email.trim().toLowerCase()
        if (!address.includes('@')) {
            setError('Enter the Google account email to invite.')
            return
        }
        setInviting(true)
        setError(null)
        try {
            await inviteMember(address)
            setInvited(address)
            setEmail('')
        } catch (cause) {
            setError(
                cause instanceof Error
                    ? cause.message
                    : 'The Controller gave no reason.'
            )
        } finally {
            setInviting(false)
        }
    }

    return (
        <div className="max-w-2xl space-y-6">
            {isUnreachable(status) ? (
                <UnreachableNotice description="An Invitation can’t be sent until the Controller is reached." />
            ) : null}
            {invited ? <InvitationSent email={invited} key={invited} /> : null}
            <Card>
                <CardContent>
                    <form
                        className="space-y-4"
                        noValidate
                        onSubmit={(event) => void invite(event)}
                    >
                        <div className="space-y-2">
                            <label
                                className="block font-medium text-sm"
                                htmlFor={emailId}
                            >
                                Google account email
                            </label>
                            <Input
                                className="max-w-md"
                                disabled={inviting}
                                id={emailId}
                                onChange={(event) =>
                                    setEmail(event.target.value)
                                }
                                placeholder="family@gmail.com"
                                type="email"
                                value={email}
                            />
                        </div>
                        {error ? (
                            <Notice
                                description={error}
                                title="Couldn’t send the Invitation"
                                tone="destructive"
                            />
                        ) : null}
                        <Button
                            busy={inviting}
                            disabled={
                                inviting || !connected || email.trim() === ''
                            }
                            type="submit"
                        >
                            {inviting ? 'Inviting…' : 'Send Invitation'}
                        </Button>
                    </form>
                </CardContent>
            </Card>
        </div>
    )
}

function InvitationSent({ email }: { email: string }) {
    const [copied, setCopied] = useState(false)
    const steps = [
        `Sign in with Google at ${env.NEXT_PUBLIC_DASHBOARD_URL}/sign-in`,
        `Use this Google account: ${email}`,
    ].join('\n')

    async function copy() {
        await navigator.clipboard.writeText(steps)
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
    }

    return (
        <Notice
            action={
                <Button onClick={() => void copy()} size="sm" variant="outline">
                    <CopyIcon data-icon="inline-start" />
                    {copied ? 'Copied' : 'Copy instructions'}
                </Button>
            }
            description={
                <p className="whitespace-pre-wrap break-words">{steps}</p>
            }
            icon={MailIcon}
            title={`Invited ${email}`}
        />
    )
}
