/**
 * The Owner confirms the Controller a backup came from is retired before
 * restoring it elsewhere (NEM-147): the restored Controller takes over its
 * Home and identity, and the old one stops working for good.
 */
export function RetirementConfirmation(props: {
    checked: boolean
    onChange: (checked: boolean) => void
}) {
    return (
        <div className="space-y-2 rounded-sm border border-destructive/40 bg-destructive/10 p-3 text-sm">
            <p>
                This backup is from another controller. Once it is restored
                here, this controller becomes that Home and the old controller
                stops working for good, even if it is turned on again.
            </p>
            <label className="flex items-start gap-2">
                <input
                    checked={props.checked}
                    className="mt-1"
                    onChange={(event) => props.onChange(event.target.checked)}
                    type="checkbox"
                />
                <span>The old controller is turned off for good.</span>
            </label>
        </div>
    )
}
