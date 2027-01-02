import { createContext, type ReactNode, useContext } from 'react'

const PaneShown = createContext(true)

export function SettingsPane({
    shown,
    children,
}: {
    shown: boolean
    children: ReactNode
}) {
    return (
        <PaneShown value={shown}>
            <div
                className="divide-y *:py-8 *:first:pt-0 *:last:pb-0"
                hidden={!shown}
            >
                {children}
            </div>
        </PaneShown>
    )
}

export function usePaneShown(): boolean {
    return useContext(PaneShown)
}

export function useCloseWithPaneKey(): string {
    return usePaneShown() ? 'shown' : 'hidden'
}
