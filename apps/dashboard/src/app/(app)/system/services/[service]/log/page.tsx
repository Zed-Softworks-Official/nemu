import { auth } from '@clerk/nextjs/server'
import { hasServiceLog } from '@nemu/controller/system'
import { notFound } from 'next/navigation'
import { ServiceLog } from '~/components/dashboard/service-log'

export default async function ServiceLogPage({
    params,
}: {
    params: Promise<{ service: string }>
}) {
    await auth.protect()
    const { service } = await params
    if (!hasServiceLog(service)) notFound()
    return <ServiceLog service={service} />
}
