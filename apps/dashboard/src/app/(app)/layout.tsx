import { auth } from '@clerk/nextjs/server'
import { SidebarInset, SidebarProvider } from '@nemu/ui/components/sidebar'
import { AutomationBanners } from '~/components/automations/automation-banners'
import { CloudBackupBanner } from '~/components/backups/cloud-backup-banner'
import { ChannelRedirect } from '~/components/channel-redirect'
import { Header } from '~/components/header/header'
import { PairingGate } from '~/components/pairing-gate'
import { PlanProvider } from '~/components/plan/plan-provider'
import { PlanWithoutHome } from '~/components/plan/plan-without-home'
import { TrialBanner } from '~/components/plan/trial-banner'
import { AppSidebar } from '~/components/sidebar/app-sidebar'
import { SignedOutRedirect } from '~/components/signed-out-redirect'
import { UpdateGate } from '~/components/update-gate'
import { FallbackBanner } from '~/components/updates/fallback-notice'

export default async function AppLayout({
    children,
}: Readonly<{ children: React.ReactNode }>) {
    await auth.protect()

    return (
        <SignedOutRedirect>
            <PairingGate withoutHome={{ '/plan': <PlanWithoutHome /> }}>
                <ChannelRedirect>
                    <UpdateGate>
                        <PlanProvider>
                            <SidebarProvider
                                style={
                                    {
                                        '--sidebar-width':
                                            'calc(var(--spacing) * 64)',
                                        '--header-height':
                                            'calc(var(--spacing) * 14)',
                                    } as React.CSSProperties
                                }
                            >
                                <AppSidebar variant="inset" />
                                <SidebarInset className="md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ml-3 md:peer-data-[variant=inset]:m-3 md:peer-data-[variant=inset]:ml-0 md:peer-data-[variant=inset]:rounded-sm md:peer-data-[variant=inset]:border md:peer-data-[variant=inset]:border-border md:peer-data-[variant=inset]:shadow-none">
                                    <Header />
                                    <div className="flex flex-1 flex-col p-4 lg:p-6">
                                        <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-6">
                                            <FallbackBanner />
                                            <TrialBanner />
                                            <CloudBackupBanner />
                                            <AutomationBanners />
                                            {children}
                                        </div>
                                    </div>
                                </SidebarInset>
                            </SidebarProvider>
                        </PlanProvider>
                    </UpdateGate>
                </ChannelRedirect>
            </PairingGate>
        </SignedOutRedirect>
    )
}
