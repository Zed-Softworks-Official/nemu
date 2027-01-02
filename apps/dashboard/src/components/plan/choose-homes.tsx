import type { PlanOverview } from '@nemu/controller/plans'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { useRef, useState } from 'react'
import { HomePicker } from './home-picker'
import { PlanDialog } from './plan-dialog'
import { useChooseHomes } from './use-choose-homes'

export function ChooseHomes({ overview }: { overview: PlanOverview }) {
    const { homes, homeLimit } = overview
    const opener = useRef<HTMLButtonElement>(null)
    const [open, setOpen] = useState(false)
    const [picked, setPicked] = useState<string[]>([])
    const { choose, saving, refusal } = useChooseHomes()

    if (homeLimit === 0 || homes.length <= homeLimit) return null

    return (
        <>
            <Button
                onClick={() => {
                    setPicked(
                        homes
                            .filter((home) => home.covered)
                            .map((home) => home.controllerId)
                            .slice(0, homeLimit)
                    )
                    setOpen(true)
                }}
                ref={opener}
                size="sm"
                type="button"
                variant="outline"
            >
                {homeLimit === 1 ? 'Change Home' : 'Change Homes'}
            </Button>
            <PlanDialog
                action={
                    <Button
                        busy={saving}
                        disabled={saving || picked.length !== homeLimit}
                        onClick={() =>
                            void choose(picked).then((saved) => {
                                if (saved) setOpen(false)
                            })
                        }
                        type="button"
                    >
                        {saving ? 'Saving…' : 'Save'}
                    </Button>
                }
                description={
                    homeLimit === 1
                        ? 'Your Plan covers 1 Home.'
                        : `Your Plan covers ${homeLimit} Homes.`
                }
                onClose={() => setOpen(false)}
                onClosed={() => opener.current?.focus()}
                open={open}
                title={homeLimit === 1 ? 'Change Home' : 'Change Homes'}
            >
                <HomePicker
                    disabled={saving}
                    homes={homes}
                    legend="Covered Homes"
                    limit={homeLimit}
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
        </>
    )
}
