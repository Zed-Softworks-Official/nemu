/** Hands `bytes` to the browser as a download named `name`. */
export function saveFile(name: string, bytes: Uint8Array): void {
    const url = URL.createObjectURL(
        new Blob([bytes as BlobPart], { type: 'application/octet-stream' })
    )
    const link = document.createElement('a')
    link.href = url
    link.download = name
    document.body.append(link)
    link.click()
    link.remove()
    // Give the browser a moment to start the download before freeing it.
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
