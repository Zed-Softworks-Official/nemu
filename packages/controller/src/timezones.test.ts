import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    IANA_TIMEZONES,
    isListedTimezone,
    searchTimezones,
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
})
