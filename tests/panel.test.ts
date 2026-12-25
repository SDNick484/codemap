import { describe, expect, test } from 'claude-code/testing'

import type { CodeEvent, Op } from '../src/events'
import { touch, type Touch } from '../src/paint'
import { panelLines, panelRows, tally, type Agent } from '../src/panel'

const at = (ts: number, op: Op, first: number | null = null, last = first, more: Partial<CodeEvent> = {}): CodeEvent => ({
  ts, harness: 'x', session: 's', agent: 'main', path: '/r/a', op, first_line: first, last_line: last, ok: true, ...more,
})
const AGENTS: Agent[] = [
  { id: 'main', name: 'main', letter: 'A', color: 0xffdd33, isActive: true },
  { id: 'a7', name: 'find the callers of it', letter: 'B', color: 0x55ee88, isActive: false },
]
const text = (touches: Map<string, Touch>, rows: number, cols = 60, agents = AGENTS) =>
  panelLines(touches, agents, cols, rows).map(line => line.map(part => part.text).join('').trimEnd())

test('files and lines are counted once', () => {
  const a = touch(touch(undefined, [at(1, 'read', 1, 50)], 200), [at(2, 'read', 41, 60)], 200)!
  const b = touch(touch(undefined, [at(3, 'read')], 30), [at(4, 'edit', 5)], 30)!
  const c = touch(undefined, [at(5, 'search')], null)!
  expect(tally(new Map([['a', a], ['b', b], ['c', c]]))).toEqual({ read: 2, edited: 1, lines: 90 })
})

describe('the panel', () => {
  const touches = new Map([
    ['src/a.ts', touch(undefined, [at(1, 'read', 1, 1200)], 1200)!],
    ['src/b.ts', touch(undefined, [at(3, 'edit', 7, 7, { agent: 'a7' }), at(3, 'edit', 20, 22, { agent: 'a7' })], 30)!],
    ['src/c.ts', touch(undefined, [at(2, 'edit', null, null, { ok: false })], null)!],
  ])

  test('counts, then who is active, then the newest files with agent and operation', () => {
    expect(text(touches, 10)).toEqual([
      '1 read · 1 edited · 1,200 lines read · 1 agent active',
      'A main',
      'B find the caller  edit    src/b.ts:7-22',
      'A main             failed  src/c.ts',
      'A main             read    src/a.ts:1-1200',
    ])
  })

  test('no more rows than there is room for', () => {
    expect(text(touches, 3).length).toBe(3)
    expect(text(touches, 0)).toEqual([])
  })

  test('eight files at the most', () => {
    const many = new Map(Array.from({ length: 20 }, (_, i) => [`f${i}`, touch(undefined, [at(i, 'read')], null)!]))
    const lines = text(many, 40)
    expect(lines.length).toBe(10)
    expect(lines[2]).toBe('A main  read    f19')
  })

  test('a long path keeps its end', () => {
    const deep = new Map([[`${'deep/'.repeat(20)}name.ts`, touch(undefined, [at(1, 'read', 3)], null)!]])
    const line = text(deep, 10, 40)[2]!
    expect(line.length).toBe(40)
    expect(line.endsWith('/name.ts:3')).toBe(true)
  })

  test('nobody active, and an agent never heard of', () => {
    const odd = new Map([['a', touch(undefined, [at(1, 'read', 3, 3, { agent: 'zz' })], null)!]])
    expect(text(odd, 10, 60, [])).toEqual(['1 read · 0 edited · 1 line read · 0 agents active', '', '? zz    read    a:3'])
  })
})

test('the panel takes at most half the pane, and none of a tiny one', () => {
  expect([6, 8, 12, 20, 60].map(panelRows)).toEqual([0, 4, 6, 10, 10])
})
