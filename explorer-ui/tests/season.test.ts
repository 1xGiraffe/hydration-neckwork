import { describe, expect, it } from 'vitest'
import { celebratedYear, nextOverride, pickSeason, seasonFor } from '../src/seasonal/season'

// Local-time dates: seasons follow the visitor's own calendar.
const day = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h)

describe('seasonFor', () => {
  it('maps the local date to its set, inclusive at both ends', () => {
    expect(seasonFor(day(2026, 11, 30, 23))).toBeNull()
    expect(seasonFor(day(2026, 12, 1, 0))).toBe('christmas')
    expect(seasonFor(day(2026, 12, 24))).toBe('christmas')
    expect(seasonFor(day(2026, 12, 31, 23))).toBe('christmas')
    expect(seasonFor(day(2027, 1, 1, 0))).toBe('newyear')
    expect(seasonFor(day(2027, 1, 6, 23))).toBe('newyear')
    expect(seasonFor(day(2027, 1, 7, 0))).toBeNull()
    expect(seasonFor(day(2027, 7, 15))).toBeNull()
  })
})

describe('celebratedYear', () => {
  it('is the current year in January and the next one in December', () => {
    expect(celebratedYear(day(2027, 1, 3))).toBe(2027)
    expect(celebratedYear(day(2026, 12, 19))).toBe(2027)
  })
})

describe('nextOverride', () => {
  it('lets ?season= force a set, switch off, or go back to the date', () => {
    expect(nextOverride('christmas', null)).toBe('christmas')
    expect(nextOverride('newyear', 'christmas')).toBe('newyear')
    expect(nextOverride('off', 'newyear')).toBe('off')
    expect(nextOverride('auto', 'newyear')).toBeNull()
  })

  it('keeps the stored override when the page has no or an unknown value', () => {
    expect(nextOverride(null, 'newyear')).toBe('newyear')
    expect(nextOverride('1', 'off')).toBe('off')
    expect(nextOverride(null, 'garbage')).toBeNull()
    expect(nextOverride(null, null)).toBeNull()
  })
})

describe('pickSeason', () => {
  const inSeason = day(2026, 12, 19)
  const outOfSeason = day(2026, 6, 1)

  it('shows nothing without an override while auto seasons are off', () => {
    expect(pickSeason(inSeason, null, false)).toBeNull()
    expect(pickSeason(outOfSeason, null, false)).toBeNull()
  })

  it('follows the date when auto seasons are on', () => {
    expect(pickSeason(inSeason, null, true)).toBe('christmas')
    expect(pickSeason(day(2027, 1, 2), null, true)).toBe('newyear')
    expect(pickSeason(outOfSeason, null, true)).toBeNull()
  })

  it('lets a forced set win over the date and the flag, and off win over both', () => {
    expect(pickSeason(outOfSeason, 'newyear', false)).toBe('newyear')
    expect(pickSeason(inSeason, 'newyear', true)).toBe('newyear')
    expect(pickSeason(inSeason, 'off', true)).toBeNull()
  })
})
