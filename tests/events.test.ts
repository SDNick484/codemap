import { describe, expect, test } from 'claude-code/testing'

import { lineTotal, toEvents, unmeasured } from '../src/events'

const CONTEXT = { ts: 5, harness: 'claude-code', session: 's1' }
const read = (file: object, input: object = {}) =>
  [{ tool: 'Read', file_path: '/r/a.ts', ...input }, { result: { type: 'text', file } }] as const
const hunk = (newStart: number, lines: string[], oldLines = 0, newLines = 0) => ({ newStart, lines, oldLines, newLines })

describe('events', () => {
  test('a read carries every field, with the lines the result reports', () => {
    const [call, outcome] = read({ startLine: 11, numLines: 20, totalLines: 90, content: 'secret' })
    expect(toEvents(call, outcome, CONTEXT)).toEqual([
      { ts: 5, harness: 'claude-code', session: 's1', agent: 'main', path: '/r/a.ts', op: 'read', first_line: 11, last_line: 30, ok: true },
    ])
    expect(lineTotal(call, outcome)).toBe(90)
  })

  test('no file text reaches an event', () => {
    const [call, outcome] = read({ startLine: 1, numLines: 1, totalLines: 1, content: 'secret' })
    expect(JSON.stringify(toEvents(call, outcome, CONTEXT)).includes('secret')).toBe(false)
  })

  test('a subagent is named', () => {
    const [call, outcome] = read({ startLine: 1, numLines: 1 }, { agentId: 'a7' })
    expect(toEvents(call, outcome, CONTEXT)[0]?.agent).toBe('a7')
  })

  test('an image or an empty file has no lines', () => {
    const image = toEvents({ tool: 'Read', file_path: '/r/a.png' }, { result: { type: 'image', file: { base64: '' } } }, CONTEXT)
    expect(image[0]?.first_line).toBe(null)
    const [call, outcome] = read({ startLine: 1, numLines: 0, totalLines: 0 })
    expect(toEvents(call, outcome, CONTEXT)[0]?.last_line).toBe(null)
  })

  test('an edit gives one event per hunk, without the context lines', () => {
    const structuredPatch = [
      hunk(10, [' a', ' b', '-old', '+new', '+more', ' c'], 4, 5),
      hunk(40, [' a', '-gone', ' b', '\\ No newline at end of file'], 3, 2),
    ]
    const call = { tool: 'Edit', file_path: '/r/a.ts' }
    const outcome = { result: { structuredPatch, originalFile: 'x\n'.repeat(50) } }
    const ranges = toEvents(call, outcome, CONTEXT).map(event => [event.op, event.first_line, event.last_line])
    expect(ranges).toEqual([['edit', 12, 13], ['edit', 41, 41]])
    expect(lineTotal(call, outcome)).toBe(50)
  })

  test('a denied, failed, or staged edit is not ok and has no lines', () => {
    const structuredPatch = [hunk(1, ['+x'])]
    for (const outcome of [{ deny: 'no' }, { isError: true, result: 'boom' }, { result: { structuredPatch, staged: true } }]) {
      const events = toEvents({ tool: 'Edit', file_path: '/r/a.ts' }, outcome, CONTEXT)
      expect(events.map(event => [event.ok, event.first_line])).toEqual([[false, null]])
      expect(lineTotal({ tool: 'Edit', file_path: '/r/a.ts' }, outcome)).toBe(null)
    }
  })

  test('malformed input gives nothing and throws nothing', () => {
    expect(toEvents({ tool: 'Read' }, {}, CONTEXT)).toEqual([])
    expect(toEvents({ tool: 'Other', file_path: '/r/a' }, { result: null }, CONTEXT)).toEqual([])
    const odd = toEvents({ tool: 'Edit', file_path: '/r/a' }, { result: { structuredPatch: [null, 3, { lines: 'x' }] } }, CONTEXT)
    expect(odd.map(event => event.first_line)).toEqual([null])
  })
})

/** `op path first-last`, a bang when it failed. */
const brief = (...args: Parameters<typeof toEvents>): string[] =>
  toEvents(...args).map(event =>
    `${event.op}${event.ok ? '' : '!'} ${event.path}${event.first_line === null ? '' : ` ${event.first_line}-${event.last_line}`}`,
  )

describe('writes', () => {
  test('a new file is created whole', () => {
    const call = { tool: 'Write', file_path: '/r/new.ts', content: 'a\nb\nc\n' }
    const outcome = { result: { type: 'create', filePath: '/r/new.ts', structuredPatch: [], originalFile: null } }
    expect(brief(call, outcome, CONTEXT)).toEqual(['create /r/new.ts 1-3'])
    expect(lineTotal(call, outcome)).toBe(3)
  })

  test('a file written over is edited where it changed', () => {
    const call = { tool: 'Write', file_path: '/r/a.ts', content: 'a\nB\nc' }
    const outcome = { result: { type: 'update', structuredPatch: [hunk(1, [' a', '-b', '+B', ' c'], 3, 3)], originalFile: 'a\nb\nc' } }
    expect(brief(call, outcome, CONTEXT)).toEqual(['edit /r/a.ts 2-2'])
    expect(lineTotal(call, outcome)).toBe(3)
  })

  test('a refused write is a failed edit', () => {
    expect(brief({ tool: 'Write', file_path: '/r/a.ts', content: 'x' }, { deny: 'no' }, CONTEXT)).toEqual(['edit! /r/a.ts'])
  })

  test('a notebook edit has no lines, and says when it failed', () => {
    const call = { tool: 'NotebookEdit', notebook_path: '/r/a.ipynb' }
    expect(brief(call, { result: { notebook_path: '/r/a.ipynb' } }, CONTEXT)).toEqual(['edit /r/a.ipynb'])
    expect(brief(call, { result: { error: 'no such cell' } }, CONTEXT)).toEqual(['edit! /r/a.ipynb'])
  })
})

describe('searches', () => {
  const AT = { ...CONTEXT, cwd: '/r' }
  test('Grep names its files, and the lines when it shows them', () => {
    expect(brief({ tool: 'Grep', pattern: 'x' }, { result: { mode: 'files_with_matches', filenames: ['src/a.ts', '/r/b.ts'] } }, AT)).toEqual([
      'search /r/src/a.ts',
      'search /r/b.ts',
    ])
    const content = { result: { mode: 'content', filenames: [], content: 'src/a.ts:3:x\nsrc/a.ts:4:x' } }
    expect(brief({ tool: 'Grep', pattern: 'x', output_mode: 'content' }, content, AT)).toEqual(['search /r/src/a.ts 3-4'])
  })

  test('Glob names its files', () => {
    expect(brief({ tool: 'Glob', pattern: '*.ts' }, { result: { filenames: ['a.ts'] } }, AT)).toEqual(['search /r/a.ts'])
  })

  test('a relative path with no folder to start from is skipped', () => {
    expect(brief({ tool: 'Glob', pattern: '*.ts' }, { result: { filenames: ['a.ts'] } }, CONTEXT)).toEqual([])
  })
})

describe('Bash', () => {
  const bash = (command: string, result: object = {}) =>
    [{ tool: 'Bash', command }, { result: { stdout: '', stderr: '', interrupted: false, ...result } }] as const
  const AT = { ...CONTEXT, cwd: '/r/src', lines: new Map([['/r/src/a.ts', 100], ['/r/b.ts', 8]]) }

  test('lines end where the file does', () => {
    expect(brief(...bash('cat a.ts ../b.ts'), AT)).toEqual(['read /r/src/a.ts 1-100', 'read /r/b.ts 1-8'])
    expect(brief(...bash('tail -n 5 a.ts; head -50 ../b.ts'), AT)).toEqual(['read /r/src/a.ts 96-100', 'read /r/b.ts 1-8'])
    expect(brief(...bash("sed -n '200,300p' a.ts"), AT)).toEqual([])
  })

  test('a file of unknown length: only what is sure', () => {
    expect(brief(...bash('cat c.ts'), AT)).toEqual(['read /r/src/c.ts'])
    expect(brief(...bash("sed -n '3,9p' c.ts"), AT)).toEqual(['read /r/src/c.ts 3-9'])
    expect(brief(...bash('tail -5 c.ts; tail -n +7 c.ts'), AT)).toEqual([])
  })

  test('the files to count the lines of', () => {
    expect(unmeasured(...bash('cat a.ts; tail -5 ../b.ts; rg x c.ts; rm d.ts'), '/r/src')).toEqual(['/r/src/a.ts', '/r/b.ts'])
    expect(unmeasured({ tool: 'Read', file_path: '/r/a.ts' }, {}, '/r')).toEqual([])
  })

  test('a command that failed, or whose output was cut or went elsewhere, read nothing for sure', () => {
    const [call] = bash('cat a.ts')
    expect(brief(call, { isError: true, result: 'Exit code 1' }, AT)).toEqual([])
    for (const result of [{ interrupted: true }, { persistedOutputPath: '/t' }, { backgroundTaskId: 'b1' }]) {
      expect(brief(...bash('cat a.ts', result), AT)).toEqual([])
    }
  })

  test('the files it changed come from the diff the engine made', () => {
    const files = [
      { filePath: '/r/a.ts', hunks: [hunk(4, [' x', '-y', '+z'])] },
      { filePath: '/r/new.ts', hunks: [hunk(1, ['+x', '+y'])], created: true },
      { filePath: '/r/old.ts', hunks: [hunk(0, ['-x'])], deleted: true },
    ]
    expect(brief(...bash('make fix', { bashEditDiff: { files, moreFiles: 0 } }), AT)).toEqual([
      'edit /r/a.ts 5-5',
      'create /r/new.ts 1-2',
      'delete /r/old.ts',
    ])
    expect(brief(...bash('make fix', { bashEditDiff: { files, moreFiles: 0, shared: true } }), AT)).toEqual([])
  })

  test('a file removed is told once', () => {
    const files = [{ filePath: '/r/src/a.ts', hunks: [], deleted: true }]
    expect(brief(...bash('rm a.ts', { bashEditDiff: { files, moreFiles: 0 } }), AT)).toEqual(['delete /r/src/a.ts'])
  })

  test('no command text or output reaches an event', () => {
    const events = toEvents(...bash('cat a.ts # secret', { stdout: 'secret' }), AT)
    expect(events.length).toBe(1)
    expect(JSON.stringify(events).includes('secret')).toBe(false)
  })
})
