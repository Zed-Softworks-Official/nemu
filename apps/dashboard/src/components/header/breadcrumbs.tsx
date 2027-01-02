'use client'

import {
    newRoomCopy,
    useController,
    useControllerFeature,
} from '@nemu/controller'
import { rereadsAutomation } from '@nemu/controller/automation-pushes'
import { automationCopy } from '@nemu/controller/automation-text'
import { serviceLabel } from '@nemu/controller/system'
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
import { Fragment, useEffect, useState } from 'react'

function titleCase(segment: string) {
    return segment.charAt(0).toUpperCase() + segment.slice(1)
}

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
            if (rereadsAutomation(event, automationId)) void read()
        })
        return () => {
            current = false
            unsubscribe()
        }
    }, [automationId, connection, getAutomation, supported])
    return name && name.id === automationId ? name.name : 'Automation'
}

type Crumb = { label: string; href?: string }

function crumbsFor(pathname: string, automationName: string): Crumb[] {
    const [section, second, third, fourth] = pathname.split('/').filter(Boolean)
    if (!section) return []
    const first = { label: titleCase(section), href: `/${section}` }
    if (!second) return [first]
    switch (section) {
        case 'automations':
            if (second === 'new') {
                return [first, { label: automationCopy.newAutomation }]
            }
            return [
                first,
                { label: automationName, href: `/${section}/${second}` },
                ...(third ? [{ label: titleCase(third) }] : []),
            ]
        case 'rooms':
            return [first, { label: newRoomCopy.title }]
        case 'devices':
            return [
                first,
                { label: second === 'add' ? 'Add Device' : 'Device' },
            ]
        case 'system':
            return [
                first,
                ...(third ? [{ label: serviceLabel(third) }] : []),
                ...(fourth ? [{ label: titleCase(fourth) }] : []),
            ]
        default:
            return [first, { label: titleCase(second) }]
    }
}

export function DashboardBreadcrumbs() {
    const pathname = usePathname()
    const [section, automationId] = pathname.split('/').filter(Boolean)
    const automationName = useAutomationName(
        section === 'automations' && automationId !== 'new'
            ? automationId
            : undefined
    )
    const crumbs: Crumb[] = [
        { label: 'Home', href: '/' },
        ...crumbsFor(pathname, automationName),
    ]

    return (
        <Breadcrumb>
            <BreadcrumbList>
                {crumbs.map(({ label, href }, index) => (
                    <Fragment key={`${index} ${label}`}>
                        {index > 0 ? <BreadcrumbSeparator /> : null}
                        <BreadcrumbItem>
                            {index === crumbs.length - 1 ? (
                                <BreadcrumbPage>{label}</BreadcrumbPage>
                            ) : href ? (
                                <BreadcrumbLink asChild>
                                    <Link href={href}>{label}</Link>
                                </BreadcrumbLink>
                            ) : (
                                label
                            )}
                        </BreadcrumbItem>
                    </Fragment>
                ))}
            </BreadcrumbList>
        </Breadcrumb>
    )
}
