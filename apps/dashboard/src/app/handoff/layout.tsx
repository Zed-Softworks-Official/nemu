import { HandoffSignIn } from '~/components/handoff-sign-in'

export default function HandoffLayout({
    children,
}: Readonly<{ children: React.ReactNode }>) {
    return (
        <HandoffSignIn>
            <main className="flex min-h-svh items-center justify-center bg-background p-6">
                <div className="w-full max-w-lg">{children}</div>
            </main>
        </HandoffSignIn>
    )
}
