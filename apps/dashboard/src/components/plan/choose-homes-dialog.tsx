import type { PlanOverview } from '@nemu/controller/plans'
import type { Plan } from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { useState } from 'react'
import { HomePicker } from './home-picker'
import { PlanDialog } from './plan-dialog'
import { useChooseHomes } from './use-choose-homes'

export function ChooseHomesDialog({
    homes,
    limit,
    initial,
    title,
    description,
    action,
    changingTo,
    onChosen,
    onClosed,
}: {
    homes: PlanOverview['homes']
    limit: number
    initial: string[]
    title: string
    description: string
    action: string
    changingTo?: Plan
    onChosen?: () => void
    onClosed: () => void
}) {
    const [open, setOpen] = useState(true)
    const [picked, setPicked] = useState(initial)
    const { choose, saving, refusal } = useChooseHomes()

    async function save() {
        if (!(await choose(picked, changingTo))) return
        setOpen(false)
        onChosen?.()
    }

    return (
        <PlanDialog
            action={
                <Button
                    busy={saving}
                    disabled={saving || picked.length !== limit}
                    onClick={() => void save()}
                    type="button"
                >
                    {saving ? 'Saving…' : action}
                </Button>
            }
            busy={saving}
            description={description}
            onClose={() => setOpen(false)}
            onClosed={onClosed}
            open={open}
            title={title}
        >
            <HomePicker
                disabled={saving}
                homes={homes}
                legend="Covered Homes"
                limit={limit}
                onPick={setPicked}
                picked={picked}
            />
            {refusal ? (
                <Notice
                    description={refusal}
                    title="Couldn’t change the covered Homes"
                    tone="destructive"
                />
            ) : null}
        </PlanDialog>
    )
}
