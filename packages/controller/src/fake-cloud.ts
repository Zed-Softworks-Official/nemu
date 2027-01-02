import { ApiError, PLAN_CATALOG, type Plan } from '@nemu/protocol'
import { getFunctionName, makeFunctionReference } from 'convex/server'
import type {
    CloudBackup,
    CloudBackupApi,
    CloudBackupConvex,
} from './cloud-backups.ts'

type Stored = CloudBackup & { controllerId: string; file: Uint8Array }

export type FakeCloudGrant = {
    backupId: string
    forControllerId?: string
    redeemedBy?: string
}

export class FakeCloud {
    plan: Plan
    lapsedAt: number | null = null
    usedBytes: number | null = null
    failDownloads: string | null = null
    readonly grants: FakeCloudGrant[] = []
    readonly api: CloudBackupApi = {
        listForHome: makeFunctionReference('cloudBackups:listForHome'),
        listMine: makeFunctionReference('cloudBackups:listMine'),
        downloadGrant: makeFunctionReference('cloudBackups:downloadGrant'),
        remove: makeFunctionReference('cloudBackups:remove'),
    }
    readonly convex: CloudBackupConvex

    readonly homeNames = new Map<string, string>()
    private readonly optedIn = new Set<string>()
    private readonly backups: Stored[] = []
    private nextId = 0

    constructor(options: { plan: Plan }) {
        this.plan = options.plan
        const call = async (ref: unknown, args: unknown) =>
            this.call(
                getFunctionName(ref as CloudBackupApi['listMine']),
                (args ?? {}) as Record<string, string | undefined>
            )
        this.convex = {
            query: call,
            mutation: call,
        } as unknown as CloudBackupConvex
    }

    store(controllerId: string, file: Uint8Array, keyGeneration = 1): string {
        const backupId = `cb_${++this.nextId}`
        this.backups.unshift({
            backupId,
            controllerId,
            file,
            createdAt: Date.now(),
            bytes: file.length,
            platformVersion: '0.4.0',
            keyGeneration,
        })
        return backupId
    }

    backupsOf(controllerId: string): CloudBackup[] {
        return this.backups
            .filter((backup) => backup.controllerId === controllerId)
            .map(({ controllerId: _, file: __, ...backup }) => backup)
    }

    setOptIn(controllerId: string, on: boolean): void {
        if (on && PLAN_CATALOG[this.plan].backupsPerHome === 0) {
            throw new ApiError('cloud_backup_not_entitled', 'Not entitled', 403)
        }
        if (on) {
            this.optedIn.add(controllerId)
            return
        }
        this.optedIn.delete(controllerId)
        for (const backup of this.backupsOf(controllerId)) {
            this.backups.splice(
                this.backups.findIndex((b) => b.backupId === backup.backupId),
                1
            )
        }
    }

    status(controllerId: string) {
        const backups = this.backupsOf(controllerId)
        return {
            optedIn: this.optedIn.has(controllerId),
            plan: this.plan,
            retention: PLAN_CATALOG[this.plan].backupsPerHome,
            backups: backups.length,
            usedBytes:
                this.usedBytes ??
                backups.reduce((total, backup) => total + backup.bytes, 0),
            allowedBytes: PLAN_CATALOG[this.plan].homeBytes,
            lapsedAt: this.lapsedAt,
            deleteAt:
                this.lapsedAt === null ? null : this.lapsedAt + 30 * 86_400_000,
        }
    }

    redeem(
        url: string,
        controllerId: string
    ): { file: Uint8Array; controllerId: string } | { code: string } {
        if (this.failDownloads) return { code: this.failDownloads }
        const grant =
            this.grants[Number(new URL(url).searchParams.get('grant'))]
        if (
            !grant ||
            grant.redeemedBy !== undefined ||
            (grant.forControllerId !== undefined &&
                grant.forControllerId !== controllerId)
        ) {
            return { code: 'grant_not_found' }
        }
        grant.redeemedBy = controllerId
        const stored = this.backups.find((b) => b.backupId === grant.backupId)
        return stored
            ? { file: stored.file, controllerId: stored.controllerId }
            : { code: 'grant_not_found' }
    }

    private call(name: string, args: Record<string, string | undefined>) {
        switch (name) {
            case 'cloudBackups:listForHome': {
                const controllerId = args.controllerId ?? ''
                const { backups: _, ...status } = this.status(controllerId)
                return { ...status, backups: this.backupsOf(controllerId) }
            }
            case 'cloudBackups:listMine':
                return [
                    ...new Set(this.backups.map((b) => b.controllerId)),
                ].map((controllerId) => ({
                    controllerId,
                    name: this.homeNames.get(controllerId) ?? controllerId,
                    backups: this.backupsOf(controllerId),
                }))
            case 'cloudBackups:downloadGrant': {
                const { backupId = '', forControllerId } = args
                this.grants.push({
                    backupId,
                    ...(forControllerId ? { forControllerId } : {}),
                })
                return {
                    url: `https://fake.convex.site/backups/download?grant=${this.grants.length - 1}`,
                    expiresAt: Date.now() + 600_000,
                }
            }
            case 'cloudBackups:remove': {
                const index = this.backups.findIndex(
                    (b) => b.backupId === args.backupId
                )
                if (index >= 0) this.backups.splice(index, 1)
                return null
            }
            default:
                throw new Error(`FakeCloud has no ${name}`)
        }
    }
}
