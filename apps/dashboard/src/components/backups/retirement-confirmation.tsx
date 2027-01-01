import { Notice } from '@nemu/ui/components/notice'

export function RetirementConfirmation(props: {
    checked: boolean
    onChange: (checked: boolean) => void
}) {
    return (
        <Notice
            description="Once it is restored here, this Controller becomes that Home and the old Controller stops working for good, even if it is turned on again."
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
                <span>The old Controller is turned off for good.</span>
            </label>
        </Notice>
    )
}
