import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { renderTimezoneData, timezoneData } from './generate-timezones.ts'

const ZONE1970 = `# tzdb timezone descriptions, for users who do not care about old timestamps
#codes	coordinates	TZ	comments
GB,GG,IM,JE	+513030-0000731	Europe/London
IN	+2232+08822	Asia/Kolkata
BE,LU,NL	+5050+00420	Europe/Brussels
`

const EUROPE = `# Zone	NAME		STDOFF	RULES	FORMAT	[UNTIL]
Zone	Europe/London	-0:01:15 -	LMT	1847 Dec  1
Link	Europe/London	Europe/Jersey
`

const BACKWARD = `# Link	TARGET			LINK-NAME
Link	Asia/Kolkata		Asia/Calcutta
Link	Europe/Brussels		Europe/Amsterdam	#= Europe/Brussels
Link	Etc/UTC			UTC
Link	Etc/UTC			Zulu
Link	Etc/GMT			GMT
Link	Europe/Jersey		Europe/Old_Jersey
`

describe('Home timezone list generator (NEM-441)', () => {
    it('lists zone1970 timezones plus UTC, and maps each old name to a listed one', () => {
        const data = timezoneData(ZONE1970, [EUROPE, BACKWARD])
        assert.deepEqual(data.timezones, [
            'Asia/Kolkata',
            'Europe/Brussels',
            'Europe/London',
            'UTC',
        ])
        assert.deepEqual(data.aliases, {
            'Asia/Calcutta': 'Asia/Kolkata',
            'Etc/UTC': 'UTC',
            'Europe/Amsterdam': 'Europe/Brussels',
            'Europe/Jersey': 'Europe/London',
            'Europe/Old_Jersey': 'Europe/London',
            Zulu: 'UTC',
        })
    })

    it('writes them as a module naming its tzdata release', () => {
        const module = renderTimezoneData('2026c', {
            timezones: ['Asia/Kolkata', 'UTC'],
            aliases: { 'Asia/Calcutta': 'Asia/Kolkata', Zulu: 'UTC' },
        })
        assert.match(module, /tzdata 2026c/)
        assert.match(
            module,
            /export const IANA_TIMEZONES: readonly string\[\] = \[\n {4}'Asia\/Kolkata',\n {4}'UTC',\n\]\n/
        )
        assert.match(
            module,
            /export const TIMEZONE_ALIASES: Readonly<Record<string, string>> = \{\n {4}'Asia\/Calcutta': 'Asia\/Kolkata',\n {4}Zulu: 'UTC',\n\}\n/
        )
    })
})
