import assert from 'node:assert/strict'
import { it } from 'node:test'
import {
    hexFromHue,
    hueFromHex,
    MAX_HUE,
    normalizeHex,
} from './device-color.ts'

it('turns a hue into its full color and back', () => {
    assert.equal(hexFromHue(0), '#FF0000')
    assert.equal(hexFromHue(60), '#FFFF00')
    assert.equal(hexFromHue(210), '#0080FF')
    for (let hue = 0; hue <= MAX_HUE; hue += 1) {
        assert.equal(hueFromHex(hexFromHue(hue)), hue)
    }
})

it('gives a gray the first hue', () => {
    assert.equal(hueFromHex('#FFFFFF'), 0)
})

it('accepts only six-digit hex', () => {
    assert.equal(normalizeHex(' 00ff7f '), '#00FF7F')
    assert.equal(normalizeHex('#0f7'), null)
    assert.equal(normalizeHex('green'), null)
})
