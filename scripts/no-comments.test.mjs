import assert from 'node:assert/strict'
import { test } from 'node:test'
import { languageOf, strayComments, stripComments } from './no-comments.mjs'

const strays = (text, file) =>
    strayComments(text, file).map(({ start, end }) => text.slice(start, end))

test('finds line, block and doc comments in TypeScript', () => {
    const text = [
        '// line',
        '/** doc */',
        'const a = 1 /* inline */ + 2 // trailing',
    ].join('\n')
    assert.deepEqual(strays(text, 'a.ts'), [
        '// line',
        '/** doc */',
        '/* inline */',
        '// trailing',
    ])
})

test('ignores comment-like text in strings, templates, regexes and JSX text', () => {
    const text = [
        "const url = 'https://example.com'",
        'const t = `a // b /* c */`',
        'const r = /\\/\\/x/g',
        'const el = <p>// shown to people</p>',
    ].join('\n')
    assert.deepEqual(strays(text, 'a.tsx'), [])
})

test('keeps tool directives', () => {
    const text = [
        '/// <reference types="vite/client" />',
        '// biome-ignore lint/style/noNonNullAssertion: checked above',
        '// @ts-expect-error: the library types are wrong',
        "const key = 'abc' // gitleaks:allow (a fixed test key)",
        'const x = /* @__PURE__ */ make()',
    ].join('\n')
    assert.deepEqual(strays(text, 'a.ts'), [])
    assert.equal(stripComments(text, 'a.ts'), text)
})

test('strips whole-line comments and empty JSX comment containers', () => {
    const text = [
        'export function A() {',
        '    // gone',
        '    return (',
        '        <div>',
        '            {/* gone */}',
        '            <span /* gone */ id="x" />',
        '        </div>',
        '    )',
        '}',
        '',
    ].join('\n')
    assert.equal(
        stripComments(text, 'a.tsx'),
        [
            'export function A() {',
            '    return (',
            '        <div>',
            '            <span  id="x" />',
            '        </div>',
            '    )',
            '}',
            '',
        ].join('\n')
    )
})

test('lexes Rust strings, raw strings, chars, lifetimes and nested comments', () => {
    const text = [
        '//! crate doc',
        '/// item doc',
        "fn f<'a>(s: &'a str) -> char {",
        '    let u = "// not a comment";',
        '    let r = r#"/* not "a" comment */"#;',
        "    let q = '\\''; let slash = '/';",
        '    /* outer /* nested */ still outer */',
        '    // SAFETY: the pointer is valid for the call',
        "    'x' // trailing",
        '}',
    ].join('\n')
    assert.deepEqual(strays(text, 'a.rs'), [
        '//! crate doc',
        '/// item doc',
        '/* outer /* nested */ still outer */',
        '// trailing',
    ])
})

test('finds CSS comments outside strings', () => {
    const text = 'a { /* gone */ background: url("//cdn/x.png"); }'
    assert.deepEqual(strays(text, 'a.css'), ['/* gone */'])
})

test('skips generated files', () => {
    assert.equal(
        languageOf('packages/cloud/src/functions/_generated/api.d.ts'),
        null
    )
    assert.equal(languageOf('platform/db/src/schema.rs'), null)
    assert.equal(languageOf('apps/web/src/page.tsx'), 'script')
})
