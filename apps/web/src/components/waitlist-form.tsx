'use client'

import { Show, SignInButton, useClerk } from '@clerk/nextjs'
import { isClerkAPIResponseError } from '@clerk/nextjs/errors'
import { Button } from '@nemu/ui/components/button'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { CircleCheck } from 'lucide-react'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'

type Outcome = 'idle' | 'sending' | 'joined' | 'refused' | 'failed'

function isEmailRefused(error: unknown) {
    return (
        isClerkAPIResponseError(error) &&
        error.errors.some(({ meta }) => meta?.paramName === 'email_address')
    )
}

function focusOnMount(node: HTMLElement | null) {
    node?.focus()
}

export function WaitlistForm() {
    const clerk = useClerk()
    const [emailAddress, setEmailAddress] = useState('')
    const [outcome, setOutcome] = useState<Outcome>('idle')
    const inputId = useId()
    const errorId = useId()
    const inputRef = useRef<HTMLInputElement>(null)

    useEffect(() => {
        if (outcome === 'refused') inputRef.current?.focus()
    }, [outcome])

    async function join(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        setOutcome('sending')
        try {
            const entry = await clerk.joinWaitlist({ emailAddress })
            setOutcome(entry.id === '' ? 'failed' : 'joined')
        } catch (error) {
            setOutcome(isEmailRefused(error) ? 'refused' : 'failed')
        }
    }

    if (outcome === 'joined') {
        return (
            <Notice
                className="w-full text-left outline-none"
                description={`We’ll email ${emailAddress} when your spot opens.`}
                icon={CircleCheck}
                ref={focusOnMount}
                tabIndex={-1}
                title="You’re on the waitlist"
            />
        )
    }

    if (clerk.status === 'error') {
        return (
            <Notice
                action={
                    <Button
                        onClick={() => window.location.reload()}
                        variant="outline"
                    >
                        Try again
                    </Button>
                }
                className="w-full text-left"
                description="Check your connection, then load the page again."
                title="Couldn’t load the waitlist"
                tone="destructive"
            />
        )
    }

    const sending = outcome === 'sending'
    const failed = outcome === 'failed'
    const refused = outcome === 'refused'

    return (
        <form className="flex w-full flex-col gap-3 text-left" onSubmit={join}>
            {failed ? (
                <Notice
                    description="Your place isn’t confirmed. Check your connection, then try again."
                    title="Couldn’t join the waitlist"
                    tone="destructive"
                />
            ) : null}
            <label className="font-medium text-sm" htmlFor={inputId}>
                Email address
            </label>
            <div className="flex flex-col gap-3 sm:flex-row sm:gap-2">
                <div className="flex flex-col gap-2 sm:flex-1">
                    <Input
                        aria-describedby={refused ? errorId : undefined}
                        aria-invalid={refused || undefined}
                        autoComplete="email"
                        className="h-11"
                        disabled={sending}
                        id={inputId}
                        onChange={(event) => {
                            setEmailAddress(event.target.value)
                            setOutcome('idle')
                        }}
                        placeholder="name@example.com"
                        ref={inputRef}
                        required
                        type="email"
                        value={emailAddress}
                    />
                    {refused ? (
                        <p
                            className="text-destructive text-sm"
                            id={errorId}
                            role="alert"
                        >
                            This email address can’t be used. Check it, or try
                            another one.
                        </p>
                    ) : null}
                </div>
                <Button
                    busy={sending}
                    disabled={sending || !clerk.loaded}
                    size="xl"
                    type="submit"
                >
                    {sending
                        ? 'Joining…'
                        : failed || refused
                          ? 'Try again'
                          : 'Join the waitlist'}
                </Button>
            </div>
            <Show when="signed-out">
                <p className="text-muted-foreground text-sm">
                    Already have access?{' '}
                    <SignInButton>
                        <Button
                            className="h-auto p-0 text-foreground underline"
                            type="button"
                            variant="link"
                        >
                            Sign in
                        </Button>
                    </SignInButton>
                </p>
            </Show>
        </form>
    )
}
