import { spawnSync } from 'node:child_process'

export function* tarFiles(tar) {
    let offset = 0
    while (offset + 512 <= tar.length && tar[offset] !== 0) {
        const field = (start, length) =>
            tar
                .toString('utf8', offset + start, offset + start + length)
                .replace(/\0.*$/s, '')
        const size = Number.parseInt(field(124, 12).trim() || '0', 8)
        const posix = tar.toString('latin1', offset + 257, offset + 263)
        const prefix = posix === 'ustar\0' ? field(345, 155) : ''
        const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100)
        const start = offset + 512
        if (tar[offset + 156] === 48 || tar[offset + 156] === 0) {
            yield { name, data: tar.subarray(start, start + size) }
        }
        offset = start + Math.ceil(size / 512) * 512
    }
}

export function unxz(data) {
    const { status, stdout, stderr, error } = spawnSync('xz', ['-dc'], {
        input: data,
        maxBuffer: 2 ** 30,
    })
    if (error) throw error
    if (status !== 0) throw new Error(`xz: ${stderr}`)
    return stdout
}

export function debFiles(deb) {
    let offset = 8
    while (offset + 60 <= deb.length) {
        const name = deb.toString('utf8', offset, offset + 16).trim()
        const size = Number(deb.toString('utf8', offset + 48, offset + 58))
        const start = offset + 60
        if (name.replace(/\/$/, '') === 'data.tar.xz') {
            return tarFiles(unxz(deb.subarray(start, start + size)))
        }
        offset = start + size + (size % 2)
    }
    throw new Error('the package has no data.tar.xz')
}
