import { expect, test } from 'claude-code/testing'

import { parseCounts, parseIndex, parseStatus, parseWorktrees, repoPath } from '../src/files'

const about = (size: number) => `  ctime: 1:2\n  mtime: 1:2\n  dev: 3\tino: 4\n  uid: 1\tgid: 1\n  size: ${size}\tflags: 0\n`

test('paths and sizes are read, odd names included', () => {
  const listing = `H a.ts\0${about(10)}H two words\nand a line.md\0${about(0)}H s\0${about(7)}`
  expect([...parseIndex(listing)]).toEqual([['a.ts', 10], ['two words\nand a line.md', 0], ['s', 7]])
})

test('a file a sparse checkout leaves out is not listed', () => {
  expect([...parseIndex(`S gone.ts\0${about(0)}H here.ts\0${about(5)}`)]).toEqual([['here.ts', 5]])
})

test('a list with no sizes still gives its paths, and a cut one its whole entries', () => {
  expect([...parseIndex('H a\0H b\0')]).toEqual([['a', null], ['b', null]])
  expect([...parseIndex(`H a\0${about(3)}H cut-o`)]).toEqual([['a', 3]])
  expect(parseIndex('').size).toBe(0)
})

test('status tells changed, new, and missing files apart', () => {
  const status = parseStatus([' M a.ts', 'A  b.ts', ' D gone.ts', 'D  gone too.ts', '?? new.ts', '?? nested/', 'AD c.ts', ''].join('\0'))
  expect([...status.dirty]).toEqual(['a.ts', 'b.ts', 'new.ts'])
  expect([...status.gone]).toEqual(['gone.ts', 'gone too.ts', 'c.ts'])
  expect(status.untracked).toEqual(['new.ts'])
})

test('a file in any worktree of the repo is the same file on the map', () => {
  const trees = parseWorktrees('worktree /r\nHEAD 1\nbranch refs/heads/main\n\nworktree /r/.claude/worktrees/x y\nHEAD 2\ndetached\n')
  expect(trees).toEqual(['/r', '/r/.claude/worktrees/x y'])
  expect(repoPath('/r/src/a.ts', trees)).toBe('src/a.ts')
  expect(repoPath('/r/.claude/worktrees/x y/src/a.ts', trees)).toBe('src/a.ts')
  expect(repoPath('/rest/a.ts', trees)).toBe(null)
})

test('wc counts, without its total', () => {
  expect([...parseCounts('   12 /r/a.ts\n 3 /r/two words\n  15 total\n')]).toEqual([['/r/a.ts', 12], ['/r/two words', 3]])
  expect([...parseCounts('7 /r/a.ts\n')]).toEqual([['/r/a.ts', 7]])
})
