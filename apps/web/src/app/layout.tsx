import '~/styles/globals.css'

import { ClerkProvider } from '@clerk/nextjs'
import { ui } from '@clerk/ui'
import favicon from '@nemu/assets/icons/favicon.ico'
import { ThemeProvider } from '@nemu/ui/components/theme-provider'
import { clerkAppearance } from '@nemu/ui/lib/clerk-appearance'
import { cn } from '@nemu/ui/lib/utils'
import type { Metadata } from 'next'
import { Manrope } from 'next/font/google'
import { env } from '~/env'

export const metadata: Metadata = {
    title: 'Nemu | Control everything. Share nothing.',
    description:
        'Nemu is an open-source, privacy-focused smart home Controller from Zed Softworks. Local-first control for your Devices, without sharing your life with the cloud.',
    icons: [{ rel: 'icon', url: favicon.src }],
}

const manrope = Manrope({
    subsets: ['latin'],
    variable: '--font-manrope',
})

export default function RootLayout({
    children,
}: Readonly<{ children: React.ReactNode }>) {
    return (
        <ClerkProvider
            appearance={clerkAppearance}
            prefetchUI={false}
            publishableKey={env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY}
            ui={ui}
        >
            <html
                className={cn(
                    manrope.variable,
                    manrope.className,
                    'dark antialiased'
                )}
                lang="en"
                suppressHydrationWarning
            >
                <body>
                    <ThemeProvider
                        attribute="class"
                        defaultTheme="dark"
                        disableTransitionOnChange
                        enableSystem
                    >
                        {children}
                    </ThemeProvider>
                </body>
            </html>
        </ClerkProvider>
    )
}
