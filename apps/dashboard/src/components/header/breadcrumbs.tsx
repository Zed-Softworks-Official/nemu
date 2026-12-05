'use client'

import { useController, useControllerFeature } from '@nemu/controller'
import {
    Breadcrumb,
    BreadcrumbItem,
    BreadcrumbLink,
    BreadcrumbList,
    BreadcrumbPage,
    BreadcrumbSeparator,
} from '@nemu/ui/components/breadcrumb'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Fragment, useEffect, useMemo, useState } from 'react'

function titleCase(segment: string) {
    return segment.charAt(0).toUpperCase() + segment.slice(1)
}

/**
 * The name of the Automation at `/automations/<id>`, read once the
 * Controller is connected and kept current by Automation pushes, read
 * again when Core dropped some (`homeEventsMissed`); "Automation" until it
 * is read, or if it can't be.
 */
function useAutomationName(automationId: string | undefined): string {
    const { connection, getAutomation } = useController()
    const supported = useControllerFeature('automations')
    const [name, setName] = useState<{ id: string; name: string } | null>(null)
    useEffect(() => {
        if (!automationId || !supported) return
        let current = true
        const read = () =>
            getAutomation(automationId).then(
                (automation) => {
                    if (current) {
                        setName({ id: automationId, name: automation.name })
                    }
                },
                () => {}
            )
        void read()
        const unsubscribe = connection.subscribeEvents((event) => {
            if (
                event.type === 'homeEventsMissed' ||
                (event.type === 'automationChanged' &&
                    event.automationId === automationId &&
                    event.change === 'updated')
            ) {
                void read()
            }
        })
        return () => {
            current = false
            unsubscribe()
        }
    }, [automationId, connection, getAutomation, supported])
    return name && name.id === automationId ? name.name : 'Automation'
}

export function DashboardBreadcrumbs() {
    const pathname = usePathname()
    const segments = useMemo(
        () => pathname.split('/').filter(Boolean),
        [pathname]
    )
    const automationId =
        segments[0] === 'automations' &&
        segments[1] !== undefined &&
        segments[1] !== 'new'
            ? segments[1]
            : undefined
    const automationName = useAutomationName(automationId)
    const label = (segment: string, index: number) =>
        index === 1 && automationId ? automationName : titleCase(segment)

    if (segments.length === 0) {
        return (
            <Breadcrumb>
                <BreadcrumbList>
                    <BreadcrumbItem>
                        <BreadcrumbPage>Home</BreadcrumbPage>
                    </BreadcrumbItem>
                </BreadcrumbList>
            </Breadcrumb>
        )
    }

    return (
        <Breadcrumb>
            <BreadcrumbList>
                <BreadcrumbItem>
                    <BreadcrumbLink asChild>
                        <Link href="/">Home</Link>
                    </BreadcrumbLink>
                </BreadcrumbItem>
                <BreadcrumbSeparator />
                {segments.map((segment, index) => (
                    <Fragment key={segment}>
                        <BreadcrumbItem>
                            {index === segments.length - 1 ? (
                                <BreadcrumbPage>
                                    {label(segment, index)}
                                </BreadcrumbPage>
                            ) : (
                                <BreadcrumbLink asChild>
                                    <Link
                                        href={`/${segments.slice(0, index + 1).join('/')}`}
                                    >
                                        {label(segment, index)}
                                    </Link>
                                </BreadcrumbLink>
                            )}
                        </BreadcrumbItem>

                        {index < segments.length - 1 && <BreadcrumbSeparator />}
                    </Fragment>
                ))}
            </BreadcrumbList>
        </Breadcrumb>
    )
}
