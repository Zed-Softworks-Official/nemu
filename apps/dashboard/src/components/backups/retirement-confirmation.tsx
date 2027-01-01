import { restoreCopy } from '@nemu/controller'
import { Notice } from '@nemu/ui/components/notice'

export function RetirementConfirmation(props: {
    checked: boolean
    onChange: (checked: boolean) => void
}) {
    return (
        <Notice
            description={restoreCopy.retire({
                home: 'that Home',
                controller: 'This Controller',
            })}
            role="group"
            title="This backup is from another Controller"
            tone="destructive"
        >
            <label className="mt-2 flex items-start gap-2 text-sm">
                <input
                    checked={props.checked}
                    className="mt-1 accent-primary"
                    onChange={(event) => props.onChange(event.target.checked)}
                    type="checkbox"
                />
                <span>{restoreCopy.retired}</span>
            </label>
        </Notice>
    )
}
