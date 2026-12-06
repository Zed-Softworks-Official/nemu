/**
 * A fake of Convex's Cloud backup (NEM-462) for tests: the sealed archives
 * it keeps, the Plan that entitles a Home, and the one-time download
 * grants a Controller redeems. Fake Controllers download from it as Core
 * downloads from Convex.
 */
import { ApiError } from '@nemu/protocol'
import { getFunctionName, makeFunctionReference } from 'convex/server'
import type {
    CloudBackup,
    CloudBackupApi,
    CloudBackupConvex,
    HomeCloudBackups,
} from './cloud-backups.ts'

type Plan = HomeCloudBackups['plan']

type Stored = CloudBackup & { controllerId: string; file: Uint8Array }

/** A grant Convex made, and the Controller that redeemed it. */
export type FakeCloudGrant = {
    backupId: string
    forControllerId?: string
    redeemedBy?: string
}

const RETENTION: Record<Plan, number> = { community: 0, supporter: 2, whale: 7 }

export class FakeCloud {
    /** The best Plan among the Homes' Owners. */
    plan: Plan
    /** When the Home stopped being entitled, in ms; deletion is 30 days on. */
    lapsedAt: number | null = null
    /** Every download fails with this code, as when Convex can't be reached. */
    failDownloads: string | null = null
    readonly grants: FakeCloudGrant[] = []
    readonly api: CloudBackupApi = {
        listForHome: makeFunctionReference('cloudBackups:listForHome'),
        listMine: makeFunctionReference('cloudBackups:listMine'),
        downloadGrant: makeFunctionReference('cloudBackups:downloadGrant'),
        remove: makeFunctionReference('cloudBackups:remove'),
    }
    readonly convex: CloudBackupConvex

    /** Each Home's name, as Convex keeps it; the Controller ID by default. */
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

    /** Keeps `file` as a Cloud backup of `controllerId`'s Home. */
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

    /** `POST /backups/opt-in`, as Core calls it. */
    setOptIn(controllerId: string, on: boolean): void {
        if (on && RETENTION[this.plan] === 0) {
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

    /** What Core reads as the Home's Cloud backup (`POST /backups/status`). */
    status(controllerId: string) {
        return {
            optedIn: this.optedIn.has(controllerId),
            plan: this.plan,
            retention: RETENTION[this.plan],
            backups: this.backupsOf(controllerId).length,
            lapsedAt: this.lapsedAt,
            deleteAt:
                this.lapsedAt === null ? null : this.lapsedAt + 30 * 86_400_000,
        }
    }

    /**
     * Core redeems a grant: the archive, or the code Core keeps as the
     * failed restore's.
     */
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
