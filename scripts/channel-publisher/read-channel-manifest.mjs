import { writeFile } from 'node:fs/promises'
import { BlobNotFoundError, get, head } from '@vercel/blob'

const [name, file, seconds] = process.argv.slice(2)
if (!['os/canary', 'os/stable'].includes(name) || !file || !seconds) {
    console.error(
        'usage: read-channel-manifest.mjs os/canary|os/stable FILE SECONDS'
    )
    process.exit(1)
}

const abort = new AbortController()
setTimeout(() => abort.abort(), Number(seconds) * 1000).unref()
const abortSignal = abort.signal
const stored = await head(`releases/${name}.json`, { abortSignal }).catch(
    (error) => {
        if (error instanceof BlobNotFoundError) return null
        throw error
    }
)
if (stored) {
    const read = await get(stored.url, {
        access: 'public',
        abortSignal,
        headers: { 'accept-encoding': 'identity' },
    })
    if (read?.blob.etag !== stored.etag) {
        console.error(`the Blob store still serves an earlier ${name}.json`)
        process.exit(1)
    }
    await writeFile(
        file,
        Buffer.from(await new Response(read.stream).arrayBuffer())
    )
}
