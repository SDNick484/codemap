import { describe, expect, test } from 'claude-code/testing'

import type { CodeEvent, Op } from '../src/events'
import { layout } from '../src/layout'
import { createFrame, DEFAULT_COLOR, FADE_MS, touch, type FrameOptions, type Mark, type Touch } from '../src/paint'

const event = (op: Op, first: number | null = null, last = first, more: Partial<CodeEvent> = {}): CodeEvent => ({
  ts: 0, harness: 'x', session: 's', agent: 'main', path: '/r/a', op, first_line: first, last_line: last, ok: true, ...more,
})

const FILES = [{ path: 'a', size: 3600 }, { path: 'b', size: 3600 }]
const SIZES = new Map(FILES.map(({ path, size }) => [path, size]))

/** A map of two files side by side, 10x5 each, as rows of cells. */
function painted(touches: Record<string, Touch | undefined>, options: Partial<FrameOptions> = {}, now = 0, marks: Mark[] = []) {
  const known = new Map(Object.entries(touches).filter((entry): entry is [string, Touch] => entry[1] !== undefined))
  const frame = createFrame(layout(FILES, 20, 5), SIZES, known, options)
  const read = () => {
    const words = new Uint32Array(Uint8Array.from(atob(frame.encode()), char => char.charCodeAt(0)).buffer)
    return (x: number, y: number) => {
      const at = (y * 20 + x) * 3
      return { char: String.fromCharCode(words[at]!), color: words[at + 1]!, background: words[at + 2]! }
    }
  }
  frame.paint(known.keys(), now, marks)
  return { frame, at: read(), read, height: frame.encode().length / 4 * 3 / 12 / 20 }
}
const row = (at: ReturnType<ReturnType<typeof painted>['read']>, y: number, from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => at(from + i, y).char).join('')

describe('what a file keeps of its touches', () => {
  test('a failed edit marks the file until one lands', () => {
    const failed = touch(undefined, [event('edit', null, null, { ok: false })], null)!
    expect([failed.isFailed, failed.ranges.edit.length, failed.last.ok]).toEqual([true, 0, false])
    expect(touch(failed, [event('edit', 3)], null)!.isFailed).toBe(false)
    expect(touch(failed, [event('read', 3)], null)!.isFailed).toBe(true)
  })

  test('a failed read is no touch', () => {
    expect(touch(undefined, [event('read', null, null, { ok: false })], null)).toBe(undefined)
  })

  test('one call may read and edit', () => {
    const both = touch(undefined, [event('read', 1, 5), event('edit', 9)], null)!
    expect([both.ranges.read, both.ranges.edit, both.last.kind]).toEqual([[[1, 5]], [[9, 9]], 'edit'])
  })

  test('every agent that touched it is kept', () => {
    const one = touch(undefined, [event('read', 1)], null)
    const two = touch(one, [event('read', 1, 1, { agent: 'a7' })], null)!
    expect([...two.agents]).toEqual(['main', 'a7'])
    expect([two.last.agent, two.last.op]).toEqual(['a7', 'read'])
  })
})

describe('pins', () => {
  // The lower right corner of a's tile
  const pins = (touched: Touch | undefined, dirty: string[] = []) => row(painted({ a: touched }, { dirty: new Set(dirty) }).at, 4, 6, 10)

  test('M for a change not committed, touched or not', () => {
    expect(pins(undefined, ['a'])).toBe('   M')
    expect(pins(undefined, ['b'])).toBe('    ')
  })
  test('! for a failed edit', () => {
    expect(pins(touch(undefined, [event('edit', null, null, { ok: false })], null))).toBe('   !')
  })
  test('2 for two agents', () => {
    const one = touch(undefined, [event('read', 1)], null)
    expect(pins(touch(one, [event('read', 1, 1, { agent: 'a7' })], null))).toBe('   2')
  })
  test('all of them, the failure first', () => {
    const both = touch(touch(undefined, [event('read', 1)], null), [event('edit', null, null, { ok: false, agent: 'a7' })], null)
    expect(pins(both, ['a'])).toBe(' !2M')
  })
})

describe('markers', () => {
  const mark = (path: string, line: number | null, letter = 'A'): Mark => ({ path, line, letter, color: 0xffdd33 })
  const find = (at: (x: number, y: number) => { char: string; background: number }) => {
    const out: string[] = []
    for (let y = 0; y < 5; y += 1) for (let x = 0; x < 20; x += 1) if (at(x, y).background === 0xffdd33) out.push(`${at(x, y).char}${x},${y}`)
    return out
  }

  test('an agent stands on the line it is at, and leaves nothing behind when it moves', () => {
    const { frame, at, read } = painted({ a: touch(undefined, [event('read', 51, 60)], 100) }, {}, 0, [mark('a', 51)])
    expect(find(at)).toEqual(['A5,2'])
    frame.paint([], 0, [mark('b', null)])
    expect(find(read())).toEqual(['A10,0'])
    frame.paint([], 0, [])
    expect(find(read())).toEqual([])
  })

  test('two on one line stand side by side', () => {
    expect(find(painted({}, {}, 0, [mark('b', null), mark('b', null, 'B')]).at)).toEqual(['A10,0', 'B11,0'])
  })

  test('a file not on the map has none', () => {
    expect(find(painted({}, {}, 0, [mark('zzz', 1)]).at)).toEqual([])
  })
})

describe('without color or motion', () => {
  const read = touch(undefined, [event('read', 41, 100)], 100)

  test('no color: shades in the terminal\'s own colors', () => {
    const { at } = painted({ a: read }, { isMono: true, dirty: new Set(['a']) }, 0, [{ path: 'a', line: 1, letter: 'A', color: 0xffdd33 }])
    for (let y = 0; y < 5; y += 1) {
      for (let x = 0; x < 20; x += 1) expect([at(x, y).color, at(x, y).background]).toEqual([DEFAULT_COLOR, DEFAULT_COLOR])
    }
    expect(at(5, 3).char).toBe('▒')
    expect(at(15, 3).char).toBe(' ')
    expect(at(0, 0).char).toBe('A')
    expect(at(9, 4).char).toBe('M')
  })

  test('no color: searched, read, and edited differ', () => {
    const shade = (op: Op) => painted({ a: touch(undefined, [event(op)], 100) }, { isMono: true }).at(5, 3).char
    expect(new Set([shade('search'), shade('read'), shade('edit'), ' ']).size).toBe(4)
  })

  test('less motion: a touch looks the same from its first moment to its last', () => {
    const shot = (now: number, isStill: boolean) => painted({ a: read }, { isStill }, now).frame.encode()
    expect(shot(0, true)).toBe(shot(FADE_MS * 2, true))
    expect(shot(0, false) === shot(FADE_MS * 2, false)).toBe(false)
  })
})

test('the panel is written under the map, cut at the edge', () => {
  const { frame, read, height } = painted({}, { panelRows: 2 })
  expect(height).toBe(7)
  frame.write([[{ text: 'one ', color: 0xffffff }, { text: 'x'.repeat(40), color: 0x999999 }], [{ text: 'é…中', color: 0x999999 }]])
  expect(row(read(), 5, 0, 20)).toBe('one ' + 'x'.repeat(16))
  expect(row(read(), 6, 0, 5)).toBe('é…?  ')
  frame.write([])
  expect(row(read(), 5, 0, 20)).toBe(' '.repeat(20))
})
