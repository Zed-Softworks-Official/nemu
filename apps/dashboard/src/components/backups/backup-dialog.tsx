import {
    type BackupEntry,
    OLD_FILES_KEEP_OLD_KEY,
    type RestoreKey,
} from '@nemu/controller'
import { Input } from '@nemu/ui/components/input'
import { formatWhen } from './backup-format'

export type RestoreSource =
    | { kind: 'file'; file: Uint8Array; name: string }
    | { kind: 'cloud'; backupId: string; createdAt: number }

/** What the one confirmation dialog on the page is asking. */
export type Pending =
    | {
          kind: 'restore'
          source: RestoreSource
          /** The backup is another Controller's (NEM-147). */
          needsRetirement: boolean
          /** This browser's key that opens the backup, if it holds one. */
          storedKey: RestoreKey | null
          /**
           * Ask for the Recovery Key: the Controller may not hold the key
           * that opens the backup, and this browser doesn't.
           */
          askKey: boolean
          /** Core refused for want of the key: the Recovery Key is needed. */
          keyRefusal: string | null
      }
    | { kind: 'deleteLocal'; entry: BackupEntry }
    | { kind: 'deleteCloud'; entry: BackupEntry; last: boolean }
    | { kind: 'cloudOff' }
    | { kind: 'replaceRecoveryKey' }

export type RestoreRequest = Extract<Pending, { kind: 'restore' }>

/** What the confirmation dialog says for `pending`, in one place. */
export function describeDialog(pending: Pending): {
    title: string
    body: string
    action: string
} {
    switch (pending.kind) {
        case 'restore':
            return {
                title: 'Restore this backup?',
                body: `This replaces this Home with the backup${
                    pending.source.kind === 'file'
                        ? ` in ${pending.source.name}`
                        : ` from ${formatWhen(pending.source.createdAt)}`
                }. Everything changed since then is lost. The Controller restarts, and if the restore fails it puts the current Home back.`,
                action: 'Restore',
            }
        case 'deleteLocal':
            return {
                title: 'Delete this record?',
                body: 'This removes Nemu’s record of the backup file. The file itself isn’t touched: delete it yourself wherever it was saved.',
                action: 'Delete record',
            }
        case 'deleteCloud':
            return pending.last
                ? {
                      title: 'Delete the only Cloud backup?',
                      body: 'This is the Home’s only Cloud backup. Once it is deleted there is no Cloud backup to restore until the next one runs.',
                      action: 'Delete',
                  }
                : {
                      title: 'Delete this Cloud backup?',
                      body: 'This deletes the Cloud backup from Nemu cloud. It can’t be undone.',
                      action: 'Delete',
                  }
        case 'cloudOff':
            return {
                title: 'Turn off Cloud backup?',
                body: 'Turning off Cloud backup deletes this Home’s Cloud backups from Nemu cloud. Download one first if you want to keep it.',
                action: 'Turn off',
            }
        case 'replaceRecoveryKey':
            return {
                title: 'Replace the Recovery Key?',
                body: `A new Recovery Key is made and shown once. The old one stops recovering Owner access. ${OLD_FILES_KEEP_OLD_KEY.replace('the old key', 'the old Recovery Key or an Owner device')}`,
                action: 'Replace',
            }
    }
}

/**
 * Asks for the Recovery Key a restore may need, as Restore a Home does:
 * neither this browser nor, perhaps, the Controller holds the key the
 * backup was made under. Required once Core refused without it.
 */
export function RecoveryKeyField(props: {
    value: string
    onChange: (value: string) => void
    refusal: string | null
}) {
    return (
        <div className="space-y-1 text-sm">
            {props.refusal ? (
                <p className="text-destructive text-xs" role="alert">
                    {props.refusal}
                </p>
            ) : null}
            <label
                className="block text-muted-foreground text-xs"
                htmlFor="restore-recovery-key"
            >
                Recovery Key
            </label>
            <Input
                aria-describedby="restore-recovery-key-hint"
                autoComplete="off"
                id="restore-recovery-key"
                onChange={(event) => props.onChange(event.target.value)}
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                value={props.value}
            />
            <span
                className="block text-muted-foreground text-xs"
                id="restore-recovery-key-hint"
            >
                This browser doesn’t hold the Backup key this backup was made
                under{props.refusal ? ', and neither does the Controller' : ''}.
                Use the Recovery Key from when it was made, or restore from the
                Nemu app on an Owner’s phone that holds that key.
            </span>
        </div>
    )
}
