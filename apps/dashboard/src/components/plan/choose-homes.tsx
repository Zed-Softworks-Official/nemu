import type { PlanOverview } from '@nemu/controller/plans'
import { Button } from '@nemu/ui/components/button'
import { useRef, useState } from 'react'
import { ChooseHomesDialog } from './choose-homes-dialog'

export function ChooseHomes({ overview }: { overview: PlanOverview }) {
    const { homes, homeLimit } = overview
    const opener = useRef<HTMLButtonElement>(null)
    const [choosing, setChoosing] = useState(false)

    if (homeLimit === 0 || homes.length <= homeLimit) return null

    const label = homeLimit === 1 ? 'Change Home' : 'Change Homes'
    return (
        <>
            <Button
                onClick={() => setChoosing(true)}
                ref={opener}
                size="sm"
                type="button"
                variant="outline"
            >
                {label}
            </Button>
            {choosing ? (
                <ChooseHomesDialog
                    action="Save"
                    description={
                        homeLimit === 1
                            ? 'Your Plan covers 1 Home.'
                            : `Your Plan covers ${homeLimit} Homes.`
                    }
                    homes={homes}
                    initial={homes
                        .filter((home) => home.covered)
                        .map((home) => home.controllerId)
                        .slice(0, homeLimit)}
                    limit={homeLimit}
                    onClosed={() => {
                        setChoosing(false)
                        opener.current?.focus()
                    }}
                    title={label}
                />
            ) : null}
        </>
    )
}
