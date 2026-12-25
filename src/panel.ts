// The text under the map: counts, the agents at work, and the files touched last.

import type { Segment, Touch } from './paint'

export type Agent = {
  id: string
  name: string
  /** Stands for the agent on the map. */
  letter: string
  color: number
  isActive: boolean
}

/** Told apart from each other and from the map's blue, white, and orange. Used again past the eighth agent. */
export const AGENT_COLORS = [0xffdd33, 0x55ee88, 0xff66cc, 0x66eeee, 0xbb88ff, 0xff6655, 0xbbee44, 0x99bbff] as const

const RECENT = 8
const TEXT = 0xccccdd
const QUIET = 0x8899aa
const FAILED = 0xff6666

/** Rows of a pane that go to the panel: none of a tiny one, half at the most. */
export const panelRows = (rows: number): number => (rows < 8 ? 0 : Math.min(2 + RECENT, Math.floor(rows / 2)))

export function tally(touches: ReadonlyMap<string, Touch>): { read: number; edited: number; lines: number } {
  let read = 0
  let edited = 0
  let lines = 0
  for (const { ranges, total } of touches.values()) {
    if (ranges.read.length > 0) read += 1
    if (ranges.edit.length > 0) edited += 1
    for (const [first, last] of ranges.read) lines += Math.max(0, Math.min(last, total ?? (last === Infinity ? 0 : last)) - first + 1)
  }
  return { read, edited, lines }
}

const plural = (count: number, noun: string): string => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`

function lineSpan({ last }: Touch): string {
  const known = last.ranges.filter(([, end]) => end !== Infinity)
  if (known.length === 0) return ''
  const first = Math.min(...known.map(range => range[0]))
  const end = Math.max(...known.map(range => range[1]))
  return first === end ? `:${first}` : `:${first}-${end}`
}

export function panelLines(touches: ReadonlyMap<string, Touch>, agents: readonly Agent[], cols: number, rows: number): Segment[][] {
  const { read, edited, lines } = tally(touches)
  const active = agents.filter(agent => agent.isActive)
  const out: Segment[][] = [
    [
      {
        text: `${read} read · ${edited} edited · ${plural(lines, 'line')} read · ${plural(active.length, 'agent')} active`,
        color: TEXT,
      },
    ],
    active.flatMap(({ letter, name, color }) => [
      { text: `${letter} `, color },
      { text: `${name.slice(0, 24)}  `, color: TEXT },
    ]),
  ]
  const recent = [...touches].sort(([, a], [, b]) => b.last.ts - a.last.ts).slice(0, RECENT)
  const agentOf = (id: string) => agents.find(one => one.id === id) ?? { letter: '?', name: id, color: QUIET }
  // As wide as the longest name shown, up to a quarter of the pane
  const width = Math.min(Math.floor(cols / 4), Math.max(4, ...recent.map(([, { last }]) => agentOf(last.agent).name.length)))
  for (const [path, touched] of recent) {
    const { agent: id, ok, op } = touched.last
    const agent = agentOf(id)
    const before = [
      { text: `${agent.letter} `, color: agent.color },
      { text: `${agent.name.slice(0, width).padEnd(width)}  `, color: QUIET },
      { text: `${(ok ? op : 'failed').padEnd(6)}  `, color: ok ? QUIET : FAILED },
    ]
    const room = cols - before.reduce((sum, { text }) => sum + text.length, 0)
    const where = path + lineSpan(touched)
    out.push([...before, { text: where.length > room ? `…${where.slice(where.length - Math.max(0, room - 1))}` : where, color: TEXT }])
  }
  return out.slice(0, rows)
}
