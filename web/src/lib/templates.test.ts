import { describe, expect, it } from 'vitest'
import { BRIEF_TEMPLATES, DEFAULT_BRIEF } from './composer'

describe('BRIEF_TEMPLATES', () => {
  it('starts with the default brief', () => {
    expect(BRIEF_TEMPLATES[0]?.text).toBe(DEFAULT_BRIEF)
  })
  it('has unique labels and briefs within the 4000-character limit', () => {
    expect(new Set(BRIEF_TEMPLATES.map((t) => t.label)).size).toBe(BRIEF_TEMPLATES.length)
    for (const t of BRIEF_TEMPLATES) {
      expect(t.goal.length).toBeGreaterThan(0)
      expect([...t.text].length).toBeGreaterThan(0)
      expect([...t.text].length).toBeLessThanOrEqual(4000)
    }
  })
})
