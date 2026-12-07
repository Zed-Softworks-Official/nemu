import { File, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'

export async function shareBackupFile(
    file: Uint8Array,
    name: string
): Promise<void> {
    if (!(await Sharing.isAvailableAsync())) {
        throw new Error('This phone can’t share files.')
    }
    const cached = new File(Paths.cache, name)
    if (cached.exists) cached.delete()
    cached.create()
    try {
        await cached.write(file)
        await Sharing.shareAsync(cached.uri, {
            dialogTitle: 'Save the Home backup',
            mimeType: 'application/octet-stream',
        })
    } finally {
        if (cached.exists) cached.delete()
    }
}
