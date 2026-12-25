import { describe, expect, test } from 'claude-code/testing'

import { layout, sizeCap, type FileSize, type Layout } from '../src/layout'
import { cases } from './cases/layout'

const repo = (folders: number, each: number): FileSize[] =>
  Array.from({ length: folders * each }, (_, i) => ({
    path: `pkg${i % folders}/src/part${i % 7}/file${i}.ts`,
    size: (i * 7919) % 20_000,
  }))

/** How many times each cell is covered, by a tile or a header row. */
function coverage(map: Layout): number[] {
  const seen = new Array<number>(map.cols * map.rows).fill(0)
  for (const { x, y, w, h } of [...map.tiles, ...map.headers.map(header => ({ ...header, h: 1 }))]) {
    for (let row = y; row < y + h; row += 1) for (let column = x; column < x + w; column += 1) seen[row * map.cols + column]! += 1
  }
  return seen
}

describe('layout', () => {
  test('every cell is covered once and every file has a slot, at any size', () => {
    const repos = [repo(1, 1), repo(3, 4), repo(40, 25), repo(1, 900), Array.from({ length: 700 }, (_, i) => ({ path: `f${i}`, size: i }))]
    for (const files of repos) {
      for (const [cols, rows] of [[1, 1], [3, 2], [7, 3], [40, 12], [72, 45], [200, 60]] as const) {
        const map = layout(files, cols, rows)
        expect(coverage(map).every(times => times === 1)).toBe(true)
        expect(files.every(file => map.slots.has(file.path))).toBe(true)
        expect(map.tiles.reduce((sum, tile) => sum + tile.files, 0)).toBe(files.length)
      }
    }
  })

  test('no files, or no room, gives an empty map', () => {
    expect(layout([], 40, 20).tiles).toEqual([])
    expect(layout(repo(1, 3), 0, 20).tiles).toEqual([])
  })

  test('area follows size, and one lockfile cannot dominate', () => {
    const files = [
      ...Array.from({ length: 30 }, (_, i) => ({ path: `src/f${i}`, size: i < 15 ? 1000 : 4000 })),
      { path: 'lock.json', size: 5_000_000 },
    ]
    const map = layout(files, 100, 50)
    const area = (path: string) => {
      const tile = map.tiles[map.slots.get(path)!.tile]!
      return tile.w * tile.h
    }
    expect(area('src/f20') > area('src/f3') * 2).toBe(true)
    expect(area('lock.json') > area('src/f20')).toBe(true)
    expect(area('lock.json') < 5000 * 0.1).toBe(true)
  })

  test('the cap leaves a file at most its share', () => {
    const sizes = [...new Array<number>(40).fill(1000), 9_000_000, 8_000_000]
    const cap = sizeCap(sizes)
    const total = sizes.reduce((sum, size) => sum + Math.min(cap, size), 0)
    expect(cap / total < 0.051).toBe(true)
  })

  test('a large repo folds to folders, and files share their folder tile in order', () => {
    const map = layout(repo(20, 300), 60, 30)
    expect(map.tiles.length <= (60 * 30) / 4).toBe(true)
    expect(map.tiles.every(tile => tile.kind === 'folder')).toBe(true)
    const slot = map.slots.get('pkg0/src/part0/file0.ts')!
    expect(slot.to > slot.from).toBe(true)
  })

  test('a chain of single folders reads as one', () => {
    const files = ['A', 'B', 'C'].map(name => ({ path: `src/main/java/${name}.java`, size: 100 }))
    expect(layout(files, 40, 12).headers.map(header => header.label)).toEqual(['src/main/java/'])
  })

  test('the same input gives the same map', () => {
    expect(layout(repo(9, 9), 80, 40).tiles).toEqual(layout(repo(9, 9).reverse(), 80, 40).tiles)
  })
})

for (const { name, files, cols, rows, tiles, headers, slots } of cases) {
  test(`shared case: ${name}`, () => {
    const map = layout(files.map(([path, size]) => ({ path, size })), cols, rows)
    expect(map.tiles.map(t => [t.kind, t.path, t.label, t.files, t.x, t.y, t.w, t.h])).toEqual(tiles)
    expect(map.headers.map(h => [h.path, h.label, h.x, h.y, h.w])).toEqual(headers)
    const found = [...map.slots].map(([path, slot]) => [path, slot.tile, slot.from, slot.to])
    expect(found.sort((a, b) => (a[0]! < b[0]! ? -1 : 1))).toEqual(slots)
  })
}
