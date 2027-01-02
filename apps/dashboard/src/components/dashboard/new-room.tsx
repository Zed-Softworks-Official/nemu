'use client'

import {
    failureTitle,
    isUnreachable,
    newRoomCopy,
    renameCopy,
    useController,
} from '@nemu/controller'
import { Button } from '@nemu/ui/components/button'
import { Card, CardContent } from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { PlusIcon } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { type ComponentProps, type FormEvent, useId, useState } from 'react'
import { UnreachableNotice } from '~/components/states'
import { useConnected } from '~/lib/use-on-reconnect'
import { asError } from './device-states'
import { Page } from './page'
import { PageHeader } from './page-header'

export function NewRoomButton(
    props: Pick<ComponentProps<typeof Button>, 'size' | 'variant'>
) {
    const label = (
        <>
            <PlusIcon data-icon="inline-start" />
            {newRoomCopy.title}
        </>
    )
    return useConnected() ? (
        <Button asChild {...props}>
            <Link href="/rooms/new">{label}</Link>
        </Button>
    ) : (
        <Button disabled {...props}>
            {label}
        </Button>
    )
}

export function NewRoom() {
    const { createRoom, status } = useController()
    const connected = useConnected()
    const router = useRouter()
    const nameId = useId()
    const [name, setName] = useState('')
    const [creating, setCreating] = useState(false)
    const [error, setError] = useState<Error | null>(null)

    async function create(event: FormEvent) {
        event.preventDefault()
        setCreating(true)
        setError(null)
        try {
            await createRoom({ name: name.trim() })
            router.push('/rooms')
        } catch (cause) {
            setError(asError(cause))
            setCreating(false)
        }
    }

    return (
        <Page>
            <PageHeader
                back={{ href: '/rooms', label: 'All Rooms' }}
                description={newRoomCopy.description}
                title={newRoomCopy.title}
            />
            {isUnreachable(status) ? (
                <UnreachableNotice description="A Room can’t be created until the Controller is reached." />
            ) : null}
            <Card className="max-w-2xl">
                <CardContent>
                    <form
                        className="space-y-4"
                        onSubmit={(event) => void create(event)}
                    >
                        <div className="space-y-2">
                            <label
                                className="block font-medium text-sm"
                                htmlFor={nameId}
                            >
                                {renameCopy.room.label}
                            </label>
                            <Input
                                className="max-w-md"
                                disabled={creating}
                                id={nameId}
                                onChange={(event) =>
                                    setName(event.target.value)
                                }
                                placeholder={newRoomCopy.placeholder}
                                value={name}
                            />
                        </div>
                        {error ? (
                            <Notice
                                description={error.message}
                                title={failureTitle.createRoom}
                                tone="destructive"
                            />
                        ) : null}
                        <div className="flex gap-2">
                            <Button
                                busy={creating}
                                disabled={
                                    creating || !connected || name.trim() === ''
                                }
                                type="submit"
                            >
                                <PlusIcon data-icon="inline-start" />
                                {creating ? 'Creating…' : 'Create Room'}
                            </Button>
                            <Button asChild variant="ghost">
                                <Link href="/rooms">Cancel</Link>
                            </Button>
                        </div>
                    </form>
                </CardContent>
            </Card>
        </Page>
    )
}
