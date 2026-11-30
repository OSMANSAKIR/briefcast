import { describe, expect, it } from 'vitest'
import { briefFromHash, links, parseHash } from './router'

describe('parseHash', () => {
  it('routes the known screens', () => {
    expect(parseHash('')).toEqual({ name: 'list' })
    expect(parseHash('#/')).toEqual({ name: 'list' })
    expect(parseHash('#/new')).toEqual({ name: 'new' })
    expect(parseHash('#/system')).toEqual({ name: 'system' })
    expect(parseHash('#/c/abc')).toEqual({ name: 'composer', id: 'abc' })
    expect(parseHash('#/c/abc/live')).toEqual({ name: 'live', id: 'abc' })
  })
  it('round-trips ids and rejects unknown paths', () => {
    expect(parseHash(links.live('a b'))).toEqual({ name: 'live', id: 'a b' })
    expect(parseHash('#/c')).toEqual({ name: 'notfound' })
    expect(parseHash('#/c/x/y/z')).toEqual({ name: 'notfound' })
  })
})

describe('reuse brief links', () => {
  it('round-trips a brief with Turkish letters, quotes and percent signs', () => {
    const brief = 'İstanbul’daki “sadık” müşterilere %30 indirim & ücretsiz kargo?'
    const href = links.newFrom(brief)
    expect(parseHash(href)).toEqual({ name: 'new' })
    expect(briefFromHash(href)).toBe(brief)
  })
  it('returns null without a brief or with a blank one', () => {
    expect(briefFromHash('#/new')).toBeNull()
    expect(briefFromHash('#/new?brief=')).toBeNull()
    expect(briefFromHash('#/new?brief=%20%20')).toBeNull()
  })
})
