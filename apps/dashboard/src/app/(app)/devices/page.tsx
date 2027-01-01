import { auth } from '@clerk/nextjs/server'
import { Button } from '@nemu/ui/components/button'
import { PlusIcon } from 'lucide-react'
import Link from 'next/link'
import { DevicesList } from '~/components/dashboard/devices-list'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'

export default async function DevicesPage() {
    await auth.protect()

    return (
        <Page>
            <PageHeader
                actions={
                    <Button asChild>
                        <Link href="/devices/add">
                            <PlusIcon data-icon="inline-start" />
                            Add Device
                        </Link>
                    </Button>
                }
                description="See and manage every Device in this Home."
                title="Devices"
            />

            <DevicesList />
        </Page>
    )
}
