import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    currentTimezoneName,
    IANA_TIMEZONES,
    isListedTimezone,
    searchTimezones,
    TIMEZONE_ALIASES,
} from './timezones.ts'

describe('Home timezone list (NEM-429)', () => {
    it('lists IANA timezones the platform knows, UTC among them', () => {
        assert.ok(IANA_TIMEZONES.length > 300)
        assert.ok(IANA_TIMEZONES.includes('UTC'))
        for (const timezone of IANA_TIMEZONES) {
            assert.doesNotThrow(
                () => new Intl.DateTimeFormat('en', { timeZone: timezone }),
                timezone
            )
        }
    })

    it('finds a timezone by its city, however it is typed', () => {
        assert.deepEqual(searchTimezones('tokyo'), ['Asia/Tokyo'])
        assert.ok(searchTimezones('new york').includes('America/New_York'))
        assert.ok(searchTimezones('NEW_YORK').includes('America/New_York'))
        assert.ok(searchTimezones('europe/lon').includes('Europe/London'))
    })

    it('puts timezones whose name starts with the search first', () => {
        assert.equal(searchTimezones('lon')[0], 'Europe/London')
    })

    it('offers a handful at a time, and nothing for an empty search', () => {
        assert.equal(searchTimezones('america').length, 8)
        assert.equal(searchTimezones('america', 3).length, 3)
        assert.deepEqual(searchTimezones('  '), [])
        assert.deepEqual(searchTimezones('olympus mons'), [])
    })

    it('says whether a name is on the list', () => {
        assert.equal(isListedTimezone('Europe/London'), true)
        assert.equal(isListedTimezone('europe/london'), false)
        assert.equal(isListedTimezone('Mars/Olympus_Mons'), false)
    })

    it('finds a timezone by an old name (NEM-439)', () => {
        assert.deepEqual(searchTimezones('calcutta'), ['Asia/Kolkata'])
        assert.deepEqual(searchTimezones('Kiev'), ['Europe/Kyiv'])
        assert.deepEqual(searchTimezones('saigon'), ['Asia/Ho_Chi_Minh'])
        assert.deepEqual(searchTimezones('asia/rangoon'), ['Asia/Yangon'])
        // Zones merged into another with the same clocks since 1970.
        assert.deepEqual(searchTimezones('amsterdam'), ['Europe/Brussels'])
    })

    it('offers a timezone once, however many of its names match', () => {
        // America/Buenos_Aires is the old name of the listed one.
        assert.deepEqual(searchTimezones('buenos'), [
            'America/Argentina/Buenos_Aires',
        ])
        const asia = searchTimezones('asia', 400)
        assert.equal(new Set(asia).size, asia.length)
    })

    it('maps every old name to a listed timezone, and no listed one', () => {
        assert.ok(Object.keys(TIMEZONE_ALIASES).length > 100)
        for (const [alias, timezone] of Object.entries(TIMEZONE_ALIASES)) {
            assert.equal(isListedTimezone(timezone), true, alias)
            assert.equal(isListedTimezone(alias), false, alias)
        }
    })

    it('names an old timezone by its listed name (NEM-441)', () => {
        assert.equal(currentTimezoneName('Asia/Calcutta'), 'Asia/Kolkata')
        assert.equal(currentTimezoneName('Etc/UTC'), 'UTC')
        assert.equal(currentTimezoneName('Europe/London'), 'Europe/London')
        assert.equal(
            currentTimezoneName('Mars/Olympus_Mons'),
            'Mars/Olympus_Mons'
        )
        assert.equal(currentTimezoneName('constructor'), 'constructor')
    })
})
