#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SCRIPT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const RUST = /\.rs$/
const CSS = /\.css$/

export const SKIPPED_PATHS = [
    /(^|\/)_generated\//,
    /(^|\/)\.expo\//,
    /(^|\/)expo-env\.d\.ts$/,
    /(^|\/)next-env\.d\.ts$/,
    /^platform\/matter-harness\/golden\//,
    /^platform\/db\/src\/schema\.rs$/,
    /^\.agents\//,
    /^\.claude\//,
]

export const DIRECTIVES = [
    /^\/[/*]\s*biome-ignore/,
    /@ts-(expect-error|ignore|nocheck|check)\b/,
    /^\/\/\/\s*<reference\b/,
    /^\/\*\s*[#@]__(PURE|NO_SIDE_EFFECTS)__\s*\*\/$/,
    /^\/[/*]\s*@jsx(ImportSource|Runtime|Frag)?\b/,
    /^\/\/\s*SAFETY:/,
    /\bgitleaks:allow\b/,
]

export function isDirective(comment) {
    return DIRECTIVES.some((pattern) => pattern.test(comment))
}

export function languageOf(file) {
    if (SKIPPED_PATHS.some((pattern) => pattern.test(file))) return null
    if (SCRIPT.test(file)) return 'script'
    if (RUST.test(file)) return 'rust'
    if (CSS.test(file)) return 'css'
    return null
}

function scriptKind(file) {
    if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX
    if (/\.(jsx|js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JSX
    return ts.ScriptKind.TS
}

export function scriptComments(text, file = 'file.tsx') {
    const source = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
        scriptKind(file)
    )
    const found = new Map()
    const jsxText = []
    const emptyJsx = []
    const add = (range) => {
        if (!found.has(range.pos)) found.set(range.pos, range)
    }
    const visit = (node) => {
        if (
            node.kind >= ts.SyntaxKind.FirstJSDocNode &&
            node.kind <= ts.SyntaxKind.LastJSDocNode
        )
            return
        if (node.kind === ts.SyntaxKind.JsxText) {
            jsxText.push([node.pos, node.end])
            return
        }
        if (node.kind === ts.SyntaxKind.JsxExpression && !node.expression) {
            emptyJsx.push([node.getStart(source), node.end])
        }
        const children = node.getChildren(source)
        if (
            children.length === 0 ||
            node.kind === ts.SyntaxKind.EndOfFileToken
        ) {
            for (const r of ts.getLeadingCommentRanges(text, node.pos) ?? [])
                add(r)
            for (const r of ts.getTrailingCommentRanges(text, node.end) ?? [])
                add(r)
        }
        for (const child of children) visit(child)
    }
    visit(source)
    const inside = (pos, spans) => spans.some(([s, e]) => pos >= s && pos < e)
    const comments = [...found.values()]
        .filter((r) => !inside(r.pos, jsxText))
        .map((r) => ({ start: r.pos, end: r.end }))
    return { comments, emptyJsx }
}

export function rustComments(text) {
    const comments = []
    let i = 0
    const n = text.length
    const skipString = (from) => {
        let j = from
        while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
        return j + 1
    }
    while (i < n) {
        const c = text[i]
        const next = text[i + 1]
        if (c === '/' && next === '/') {
            const end = text.indexOf('\n', i)
            const stop = end === -1 ? n : end
            comments.push({ start: i, end: stop })
            i = stop
            continue
        }
        if (c === '/' && next === '*') {
            let depth = 1
            let j = i + 2
            while (j < n && depth > 0) {
                if (text[j] === '/' && text[j + 1] === '*') {
                    depth++
                    j += 2
                } else if (text[j] === '*' && text[j + 1] === '/') {
                    depth--
                    j += 2
                } else j++
            }
            comments.push({ start: i, end: j })
            i = j
            continue
        }
        const raw = /^(?:b|c)?r(#*)"/.exec(text.slice(i, i + 260))
        if (raw && !/[A-Za-z0-9_]/.test(text[i - 1] ?? '')) {
            const close = `"${raw[1]}`
            const end = text.indexOf(close, i + raw[0].length)
            i = end === -1 ? n : end + close.length
            continue
        }
        if (c === '"') {
            i = skipString(i + 1)
            continue
        }
        if (c === "'") {
            if (next === '\\') {
                let j = i + 3
                while (j < n && text[j] !== "'") j++
                i = j + 1
                continue
            }
            const cp = text.codePointAt(i + 1)
            const width = cp !== undefined && cp > 0xffff ? 2 : 1
            if (text[i + 1 + width] === "'") {
                i += 2 + width
                continue
            }
            i++
            continue
        }
        if (/[A-Za-z0-9_]/.test(c)) {
            let j = i
            while (j < n && /[A-Za-z0-9_]/.test(text[j])) j++
            if ((text[i] === 'b' || text[i] === 'c') && j === i + 1) {
                i = j
                continue
            }
            i = j
            continue
        }
        i++
    }
    return comments
}

export function cssComments(text) {
    const comments = []
    let i = 0
    const n = text.length
    while (i < n) {
        const c = text[i]
        if (c === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2)
            const stop = end === -1 ? n : end + 2
            comments.push({ start: i, end: stop })
            i = stop
            continue
        }
        if (c === '"' || c === "'") {
            let j = i + 1
            while (j < n && text[j] !== c) j += text[j] === '\\' ? 2 : 1
            i = j + 1
            continue
        }
        i++
    }
    return comments
}

export function findComments(text, file) {
    const language = languageOf(file)
    if (language === 'script') return scriptComments(text, file)
    if (language === 'rust')
        return { comments: rustComments(text), emptyJsx: [] }
    if (language === 'css') return { comments: cssComments(text), emptyJsx: [] }
    return { comments: [], emptyJsx: [] }
}

export function strayComments(text, file) {
    return findComments(text, file).comments.filter(
        ({ start, end }) => !isDirective(text.slice(start, end))
    )
}

function lineOf(text, pos) {
    let line = 1
    for (let i = 0; i < pos; i++) if (text[i] === '\n') line++
    return line
}

export function stripComments(text, file) {
    const { comments, emptyJsx } = findComments(text, file)
    const strays = comments.filter(
        ({ start, end }) => !isDirective(text.slice(start, end))
    )
    const cuts = []
    for (const [start, end] of emptyJsx) {
        const kept = comments.some(
            (c) =>
                c.start >= start &&
                c.end <= end &&
                isDirective(text.slice(c.start, c.end))
        )
        if (!kept) cuts.push({ start, end })
    }
    for (const c of strays) {
        if (!cuts.some((cut) => c.start >= cut.start && c.end <= cut.end))
            cuts.push(c)
    }
    cuts.sort((a, b) => b.start - a.start)
    let out = text
    for (const { start, end } of cuts) {
        const lineStart = out.lastIndexOf('\n', start - 1) + 1
        const newline = out.indexOf('\n', end)
        const lineEnd = newline === -1 ? out.length : newline
        const before = out.slice(lineStart, start)
        const after = out.slice(end, lineEnd)
        if (before.trim() === '' && after.trim() === '') {
            const cutEnd = newline === -1 ? out.length : newline + 1
            out = out.slice(0, lineStart) + out.slice(cutEnd)
        } else {
            out =
                out
                    .slice(0, start)
                    .replace(/[ \t]+$/, (ws) =>
                        after.trim() === '' ? '' : ws
                    ) + out.slice(end)
        }
    }
    return out
}

export function checkedFiles(root) {
    return execFileSync(
        'git',
        ['ls-files', '--cached', '--others', '--exclude-standard'],
        { cwd: root, encoding: 'utf8' }
    )
        .split('\n')
        .filter((file) => file && languageOf(file))
}

export function checkComments(root, files = checkedFiles(root)) {
    const errors = []
    for (const file of files) {
        if (!languageOf(file)) continue
        let text
        try {
            text = readFileSync(join(root, file), 'utf8')
        } catch {
            continue
        }
        for (const { start, end } of strayComments(text, file)) {
            const first = text.slice(start, end).split('\n')[0].slice(0, 60)
            errors.push(
                `${file}:${lineOf(text, start)}: comment \`${first}\`: comments go stale; say it in names, types and tests instead, or run \`node scripts/no-comments.mjs --fix\``
            )
        }
    }
    return errors
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const args = process.argv.slice(2)
    const fix = args.includes('--fix')
    const named = args.filter((a) => !a.startsWith('--'))
    const files = named.length
        ? named.map((f) => resolve(f).slice(root.length + 1))
        : checkedFiles(root)
    if (fix) {
        for (const file of files) {
            if (!languageOf(file)) continue
            const path = join(root, file)
            const text = readFileSync(path, 'utf8')
            const stripped = stripComments(text, file)
            if (stripped !== text) writeFileSync(path, stripped)
        }
    }
    const errors = checkComments(root, files)
    for (const error of errors) console.error(`no-comments: ${error}`)
    process.exit(errors.length ? 1 : 0)
}
