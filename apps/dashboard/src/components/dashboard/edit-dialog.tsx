'use client'

import type { renameCopy } from '@nemu/controller'
import { Button } from '@nemu/ui/components/button'
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from '@nemu/ui/components/dialog'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { CheckIcon } from 'lucide-react'
import { type FormEvent, type ReactNode, useState } from 'react'
import { useConnected } from '~/lib/use-on-reconnect'
import { asError, DisconnectedNotice } from './device-states'
import { usePaneShown } from './settings-pane'

export function EditDialog<Draft>({
    trigger,
    title,
    description,
    saved,
    action,
    failed,
    canSave = () => true,
    onSave,
    children,
}: {
    trigger: ReactNode
    title: string
    description: string
    saved: Draft
    action: string
    failed: string
    canSave?: (draft: Draft) => boolean
    onSave: (draft: Draft) => Promise<void>
    children: (
        draft: Draft,
        setDraft: (draft: Draft) => void,
        saving: boolean
    ) => ReactNode
}) {
    const connected = useConnected()
    const shown = usePaneShown()
    const [open, setOpen] = useState(false)
    const [draft, setDraft] = useState(saved)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<Error | null>(null)
    if (open && !shown) setOpen(false)

    function changeOpen(next: boolean) {
        if (saving) return
        if (next) {
            setDraft(saved)
            setError(null)
        }
        setOpen(next)
    }

    async function save(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        event.currentTarget.focus({ preventScroll: true })
        setSaving(true)
        setError(null)
        try {
            await onSave(draft)
            setOpen(false)
        } catch (cause) {
            setError(asError(cause))
        } finally {
            setSaving(false)
        }
    }

    return (
        <Dialog onOpenChange={changeOpen} open={open}>
            <DialogTrigger asChild>{trigger}</DialogTrigger>
            <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
                <form
                    className="min-w-0 space-y-5 outline-none"
                    onSubmit={(event) => void save(event)}
                    tabIndex={-1}
                >
                    <DialogHeader className="pr-8">
                        <DialogTitle>{title}</DialogTitle>
                        <DialogDescription>{description}</DialogDescription>
                    </DialogHeader>
                    {children(draft, setDraft, saving)}
                    <DisconnectedNotice />
                    {error ? (
                        <Notice
                            description={error.message}
                            title={failed}
                            tone="destructive"
                        />
                    ) : null}
                    <DialogFooter>
                        <DialogClose asChild>
                            <Button
                                disabled={saving}
                                type="button"
                                variant="outline"
                            >
                                Cancel
                            </Button>
                        </DialogClose>
                        <Button
                            busy={saving}
                            disabled={saving || !connected || !canSave(draft)}
                            type="submit"
                        >
                            <CheckIcon data-icon="inline-start" />
                            {saving ? 'Saving…' : action}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    )
}

export function RenameDialog({
    trigger,
    name,
    copy,
    failed,
    onRename,
}: {
    trigger: ReactNode
    name: string
    copy: (typeof renameCopy)[keyof typeof renameCopy]
    failed: string
    onRename: (name: string) => Promise<void>
}) {
    return (
        <EditDialog
            action="Save name"
            canSave={(draft) => draft.trim() !== ''}
            description="Choose a name that is easy to recognize."
            failed={failed}
            onSave={async (draft) => {
                const next = draft.trim()
                if (next !== name) await onRename(next)
            }}
            saved={name}
            title={copy.title}
            trigger={trigger}
        >
            {(draft, setDraft, saving) => (
                <Input
                    aria-label={copy.label}
                    disabled={saving}
                    onChange={(event) => setDraft(event.target.value)}
                    value={draft}
                />
            )}
        </EditDialog>
    )
}
