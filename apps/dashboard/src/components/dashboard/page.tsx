import type { ReactNode } from 'react'

export function Page({ children }: { children: ReactNode }) {
    return <div className="flex w-full flex-col gap-6">{children}</div>
}

export function PageColumns({ children }: { children: ReactNode }) {
    return (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(16rem,1fr)]">
            {children}
        </div>
    )
}
