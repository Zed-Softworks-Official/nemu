const order = (char) => {
    if (char === '~') return -1
    if (char === undefined) return 0
    return /[A-Za-z]/.test(char) ? char.charCodeAt(0) : char.charCodeAt(0) + 256
}

function comparePart(a, b) {
    let i = 0
    let j = 0
    while (i < a.length || j < b.length) {
        while (/^\D/.test(a.slice(i)) || /^\D/.test(b.slice(j))) {
            const left = /\d/.test(a[i] ?? '0') ? undefined : a[i]
            const right = /\d/.test(b[j] ?? '0') ? undefined : b[j]
            if (order(left) !== order(right)) return order(left) - order(right)
            i++
            j++
        }
        const left = a.slice(i).match(/^\d*/)[0]
        const right = b.slice(j).match(/^\d*/)[0]
        if (Number(left) !== Number(right)) return Number(left) - Number(right)
        i += left.length
        j += right.length
    }
    return 0
}

function split(version) {
    const [, epoch = '0', rest] = version.match(/^(?:(\d+):)?(.*)$/)
    const dash = rest.lastIndexOf('-')
    return dash === -1
        ? { epoch, upstream: rest, revision: '' }
        : {
              epoch,
              upstream: rest.slice(0, dash),
              revision: rest.slice(dash + 1),
          }
}

export function compareDebian(a, b) {
    const left = split(a)
    const right = split(b)
    return (
        Number(left.epoch) - Number(right.epoch) ||
        comparePart(left.upstream, right.upstream) ||
        comparePart(left.revision, right.revision)
    )
}

export function compareSemver(a, b) {
    const plain = (version) => version.replace(/^v/, '').replace('-', '~')
    return comparePart(plain(a), plain(b))
}

export const upstreamVersion = (version) => split(version).upstream

export function versionLine(version) {
    const [major, minor] = version.replace(/^v/, '').split('.')
    return major === '0' ? `0.${minor}` : major
}

export function parseControl(text) {
    return text
        .split(/\n\n+/)
        .filter((stanza) => stanza.trim())
        .map((stanza) =>
            Object.fromEntries(
                stanza
                    .split(/\n(?![ \t])/)
                    .map((field) => field.match(/^([^:\s]+):\s*([\s\S]*)$/))
                    .filter(Boolean)
                    .map(([, name, value]) => [name, value.trim()])
            )
        )
}
