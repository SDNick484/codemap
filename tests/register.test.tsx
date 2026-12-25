import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const pane = (bodyColumns = 40, bodyRows = 12) =>
  ({
    plugin: 'codemap',
    component: 'Pane',
    requestId: 'codemap',
    surface: 'terminal',
    props: { title: 'codemap', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows }, view: {} },
  }) as const

type Repo = { root: string; index: Record<string, number>; status: string; worktrees: string[]; lines: Record<string, number> }

/** The engine beneath the mod: a repo of three files, and what the mod asked for. */
function engine(on: On, given: Partial<Repo> | 'none' = {}, setting: { noColor?: string; isStill?: boolean; isStuck?: boolean; hasNoTrees?: boolean } = {}) {
  const never = new Promise<never>(() => {})
  const repo: Repo = {
    root: '/r',
    index: { 'README.md': 900, 'src/a.ts': 4000, 'src/b.ts': 2000 },
    status: '',
    worktrees: ['/r'],
    lines: {},
    ...(given === 'none' ? {} : given),
  }
  const asked = { blits: [] as string[], opened: [] as object[], runs: [] as string[], redraws: 0, closed: 0, isOpen: false, isMounted: true }
  const agents: object[] = []
  const clock = mock.clock(on)
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => (setting.isStuck ? never : { value: repo.root }))
  on('session.root', () => ({ value: repo.root }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'codemap' } }))
  on('env.get', () => ({ value: setting.noColor }))
  on('settings.read', () => ({ value: { prefersReducedMotion: setting.isStill === true } }) as never)
  on('agent.list', () => (setting.isStuck ? never : { value: agents }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', () => ({ text: '' }))
  on('process.run', (_, e) => {
    if (setting.isStuck) return never
    const done = (stdout: string, exitCode = 0) => ({
      value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    })
    const [program, verb] = e.argv
    asked.runs.push(program === 'git' ? `git ${verb}` : program!)
    if (program === 'wc') return done(e.argv.slice(3).flatMap(path => (path in repo.lines ? [`${repo.lines[path]} ${path}\n`] : [])).join(''))
    if (given === 'none') return done('', 128)
    if (verb === 'rev-parse') return done(`${repo.root}\n\n`)
    if (verb === 'worktree' && setting.hasNoTrees) throw new Error('timed out')
    if (verb === 'worktree') return done(repo.worktrees.map(path => `worktree ${path}\n\n`).join(''))
    if (verb === 'status') return done(repo.status)
    let listing = ''
    let about = ''
    for (const [path, size] of Object.entries(repo.index)) {
      listing += `${about}H ${path}\0`
      about = `  size: ${size}\n`
    }
    return done(listing + about)
  })
  on('fs.stat', () => ({ value: { size: 3000 } }) as never)
  on('ui.panes', () => ({
    value: asked.isOpen ? [{ id: 'codemap', title: 'codemap', isShown: true, isFocused: false, isPlaced: true }] : [],
  }))
  on('ui.open', (_, e) => {
    asked.opened.push(e)
    asked.isOpen = true
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    asked.closed += 1
    asked.isOpen = false
    return { value: undefined }
  })
  on('ui.invalidate', () => {
    asked.redraws += 1
    return { value: undefined }
  })
  on('ui.blit', (_, e) => {
    if ('cells' in e) asked.blits.push(e.cells)
    return { value: asked.isMounted ? {} : { deny: 'not mounted' } }
  })
  return { asked, clock, repo, agents }
}

/** The rows of a drawing as text, and the colors in it. */
function look(cells: string, cols = 40) {
  const words = new Uint32Array(Uint8Array.from(atob(cells), char => char.charCodeAt(0)).buffer)
  const rows: string[] = []
  const colors = new Set<number>()
  for (let i = 0; i < words.length; i += 3) {
    const y = i / 3 / cols | 0
    rows[y] = (rows[y] ?? '') + String.fromCharCode(words[i]!)
    colors.add(words[i + 1]!).add(words[i + 2]!)
  }
  return { rows, colors, text: rows.join('\n') }
}
const BASH = { result: { stdout: '', stderr: '', interrupted: false } }

const TOGGLE = {
  command: 'codemap',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const
const READ = { result: { type: 'text', file: { filePath: '/r/src/a.ts', content: 'x', startLine: 1, numLines: 10, totalLines: 100 } } }

test('/codemap opens the pane without the keyboard, then closes it', async ($, on) => {
  const { asked } = engine(on)
  await $.session.start({ cwd: '/r', surface: 'terminal', isInteractive: true })
  expect(asked.opened.length).toBe(0)
  await $.command.run(TOGGLE)
  expect(asked.opened.length).toBe(1)
  expect('focus' in asked.opened[0]!).toBe(false)
  await $.command.run(TOGGLE)
  expect(asked.closed).toBe(1)
})

test('a read lights the map, fades, and stops the timer', async ($, on) => {
  const { asked, clock } = engine(on)
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane())
  await $.tool.call({ tool: 'Read', file_path: '/r/src/a.ts' })
  await clock.advance(400)
  expect(asked.blits.length > 1).toBe(true)
  expect(new Set(asked.blits).size > 1).toBe(true)
  await clock.advance(8000)
  const settled = asked.blits.length
  expect(settled < 45).toBe(true)
  await clock.advance(60_000)
  expect(asked.blits.length).toBe(settled)
  await ui.unmount()
})

test('a closed pane costs one refused repaint per call, and no timer', async ($, on) => {
  const { asked, clock } = engine(on)
  asked.isMounted = false
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane())
  await ui.unmount()
  await clock.advance(1000)
  const before = asked.blits.length
  await $.tool.call({ tool: 'Read', file_path: '/r/src/a.ts' })
  await clock.advance(60_000)
  expect(asked.blits.length - before <= 1).toBe(true)
})

test('the result Claude reads is the one the tool gave, even when git fails', async ($, on) => {
  engine(on, 'none')
  on('tool.call', () => READ)
  const ran = await $.tool.call({ tool: 'Read', file_path: '/r/src/a.ts' })
  expect(ran.result).toEqual(READ.result)
})

test('outside a repo the pane says so', async ($, on) => {
  engine(on, 'none')
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane())
  expect((await ui.find({ type: 'Text' }))?.text).toMatch(/needs a git repository/)
  await ui.unmount()
})

test('a resize lays the map out again', async ($, on) => {
  engine(on)
  await $.command.run(TOGGLE)
  for (const [cols, rows] of [[40, 12], [90, 30], [5, 2]] as const) {
    const ui = await $.ui.mount(pane(cols, rows))
    const raster = await ui.find({ type: 'Raster' })
    expect([raster?.props.columns, raster?.props.rows]).toEqual([cols, rows])
    await ui.unmount()
  }
})

test('an app with no Raster gets a list, redrawn as it grows', async ($, on) => {
  const { asked, clock } = engine(on)
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  await $.tool.call({ tool: 'Read', file_path: '/r/src/a.ts' })
  await clock.settle()
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /src\/a\.ts/ }))?.text).toMatch(/^A main +read +src\/a\.ts:1-10/)
  asked.redraws = 0
  await $.tool.call({ tool: 'Read', file_path: '/r/src/a.ts' })
  await clock.settle()
  expect([asked.redraws, asked.blits.length]).toEqual([1, 0])
  await ui.unmount()
})

test('a file read through Bash shows, with the lines wc counted', async ($, on) => {
  const { asked, clock } = engine(on, { lines: { '/r/src/a.ts': 120 } })
  on('tool.call', () => BASH as never)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane(60, 24))
  await $.tool.call({ tool: 'Bash', command: 'tail -20 src/a.ts; cat src' })
  await clock.settle()
  const { text } = look(asked.blits.at(-1)!, 60)
  expect(text).toMatch(/1 read · 0 edited · 20 lines read/)
  expect(text).toMatch(/read +src\/a\.ts:101-120/)
  await ui.unmount()
})

test('a subagent is named and marked while it works, and not after', async ($, on) => {
  const { asked, clock, agents } = engine(on)
  agents.push({ id: 'a7', type: 'Explore', description: 'find callers' })
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane(60, 24))
  await $.turn.start({ text: '', turnId: 't1', agentId: 'a7' } as never)
  await $.tool.call({ tool: 'Read', file_path: '/r/src/a.ts', agentId: 'a7' } as never)
  await clock.settle()
  const during = look(asked.blits.at(-1)!, 60)
  expect(during.text).toMatch(/1 agent active/)
  expect(during.text).toMatch(/B find callers/)
  expect(during.colors.has(0x55ee88)).toBe(true)
  await clock.advance(10_000)
  await $.turn.complete({ turnId: 't1', agentId: 'a7', reason: 'answer', answer: '' } as never)
  await clock.settle()
  const after = look(asked.blits.at(-1)!, 60)
  expect(after.text).toMatch(/0 agents active/)
  expect(after.text).toMatch(/B find callers +read/)
  await ui.unmount()
})

test('a file made or removed mid-session joins or leaves the map', async ($, on) => {
  const { asked, clock, repo } = engine(on)
  on('tool.call', () => BASH as never)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane(60, 24))
  repo.status = '?? brand-new.ts\0 D src/b.ts\0'
  await $.tool.call({ tool: 'Bash', command: 'make' })
  await clock.advance(5000)
  const { text } = look(asked.blits.at(-1)!, 60)
  expect(text).toMatch(/brand-new\.ts/)
  expect(/b\.ts/.test(text)).toBe(false)
  expect(text).toMatch(/M/)
  await ui.unmount()
})

test('a burst of commands asks git a few times, not once each', async ($, on) => {
  const { asked, clock } = engine(on)
  on('tool.call', () => BASH as never)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane())
  await clock.advance(5000)
  asked.runs.length = 0
  for (let i = 0; i < 30; i += 1) {
    await $.tool.call({ tool: 'Bash', command: 'make' })
    await clock.advance(100)
  }
  await clock.advance(10_000)
  const count = asked.runs.filter(run => run === 'git status').length
  expect(count >= 1 && count <= 4).toBe(true)
  await clock.advance(60_000)
  expect(asked.runs.filter(run => run === 'git status').length).toBe(count)
  await ui.unmount()
})

test('a hidden pane asks git nothing', async ($, on) => {
  const { asked, clock } = engine(on)
  asked.isMounted = false
  on('tool.call', () => BASH as never)
  await $.command.run(TOGGLE)
  asked.runs.length = 0
  await $.tool.call({ tool: 'Bash', command: 'make' })
  await clock.advance(60_000)
  expect(asked.runs).toEqual([])
})

test('a subagent in its own worktree lights the same map', async ($, on) => {
  const { asked, clock } = engine(on, { worktrees: ['/r', '/r/.claude/worktrees/w'] })
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane(60, 24))
  await $.tool.call({ tool: 'Read', file_path: '/r/.claude/worktrees/w/src/a.ts' })
  await clock.settle()
  expect(look(asked.blits.at(-1)!, 60).text).toMatch(/read +src\/a\.ts/)
  await ui.unmount()
})

test('a worktree made after the map opened lights it too, and is looked up once', async ($, on) => {
  const { asked, clock, repo } = engine(on)
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane(60, 24))
  for (const tree of ['/r/.claude/worktrees/late', '/elsewhere/tree']) {
    repo.worktrees.push(tree)
    asked.runs.length = 0
    for (const file of ['a', 'b', 'a']) await $.tool.call({ tool: 'Read', file_path: `${tree}/src/${file}.ts` })
    await clock.settle()
    const { text } = look(asked.blits.at(-1)!, 60)
    expect(text).toMatch(/2 read/)
    expect(text).toMatch(/read +src\/a\.ts/)
    expect(asked.runs.filter(run => run === 'git worktree').length).toBe(1)
  }
  await ui.unmount()
})

test('a file new to the map still shows when git cannot list worktrees', async ($, on) => {
  const setting = { hasNoTrees: false }
  const { asked, clock } = engine(on, {}, setting)
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane(60, 24))
  setting.hasNoTrees = true
  await $.tool.call({ tool: 'Read', file_path: '/r/src/ignored.ts' })
  await clock.settle()
  expect(look(asked.blits.at(-1)!, 60).text).toMatch(/read +src\/ignored\.ts/)
  await ui.unmount()
})

test('a folder that is in no worktree is asked about once', async ($, on) => {
  const { asked, clock } = engine(on)
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  asked.runs.length = 0
  for (let i = 0; i < 5; i += 1) await $.tool.call({ tool: 'Read', file_path: `/tmp/notes/${i}.md` })
  await clock.settle()
  expect(asked.runs).toEqual(['git worktree'])
})

test('NO_COLOR draws in the terminal\'s own colors', async ($, on) => {
  const { asked, clock } = engine(on, {}, { noColor: '1' })
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane())
  await $.tool.call({ tool: 'Read', file_path: '/r/src/a.ts' })
  await clock.settle()
  expect([...look(asked.blits.at(-1)!).colors]).toEqual([0x01000000])
  await ui.unmount()
})

test('reduced motion draws a touch once, with no timer', async ($, on) => {
  const { asked, clock } = engine(on, {}, { isStill: true })
  on('tool.call', () => READ)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane())
  await clock.advance(1000)
  const before = asked.blits.length
  await $.tool.call({ tool: 'Read', file_path: '/r/src/a.ts' })
  await clock.advance(60_000)
  expect(asked.blits.length - before).toBe(1)
  await ui.unmount()
})

test('a tool call waits for nothing of the mod\'s', async ($, on) => {
  engine(on, {}, { isStuck: true })
  on('tool.call', () => BASH as never)
  const ran = await $.tool.call({ tool: 'Bash', command: 'cat src/a.ts' })
  expect(ran.result).toEqual(BASH.result)
})

test('a failed call fails the same way', async ($, on) => {
  engine(on)
  on('tool.call', () => ({ isError: true, result: 'boom' }) as never)
  const ran = await $.tool.call({ tool: 'Edit', file_path: '/r/src/a.ts', old_string: 'a', new_string: 'b' })
  expect([ran.isError, ran.result]).toEqual([true, 'boom'])
})

test('redraws that overlap in a resize each get cells of their own size', async ($, on) => {
  engine(on)
  await $.command.run(TOGGLE)
  const ui = await $.ui.mount(pane(72, 49))
  const sizes = [[72, 44], [72, 49], [66, 34]] as const
  // A drawing whose cells are of another size is refused, and its Raster is not there to find
  const drawn = await Promise.all(
    sizes.map(async ([cols, rows]) => {
      await ui.redraw(pane(cols, rows).props)
      return (await ui.find({ type: 'Raster' })) !== undefined
    }),
  )
  expect(drawn).toEqual([true, true, true])
  const raster = await ui.find({ type: 'Raster' })
  expect([raster?.props.columns, raster?.props.rows]).toEqual([66, 34])
  await ui.unmount()
})
