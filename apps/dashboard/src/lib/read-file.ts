/** Reads a file the Owner picked. */
export async function readFile(file: Blob): Promise<Uint8Array> {
    if (typeof file.arrayBuffer === 'function') {
        return new Uint8Array(await file.arrayBuffer())
    }
    return await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () =>
            resolve(new Uint8Array(reader.result as ArrayBuffer))
        reader.onerror = () => reject(reader.error)
        reader.readAsArrayBuffer(file)
    })
}
