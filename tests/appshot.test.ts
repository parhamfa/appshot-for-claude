import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import {
  ALIVE_MS,
  DEAF_TARGET_WAIT_MS,
  HANDOFF_WINDOW_MS,
  INLINE_CHARS,
  STAMP_EVERY_MS,
  STAND_IN_MAX_AGE_MS,
  UNKNOWN_TARGET_WAIT_MS,
  chooseDeliverer,
  chooseHandoff,
  formatAppshot,
  labelFor,
  waitingElsewhere,
} from '../hooks/appshot-core'

const shot = {
  id: '20261007-120000-000-Safari',
  app: 'Safari',
  title: 'Pricing',
  txt: '/nowhere/window.txt',
  png: '/nowhere/window.png',
  url: 'https://example.com/pricing',
  chars: 1200,
  token: '',
}
shot.token = labelFor(shot)

test('the label names the app, the capture time and a short, bracket-free title', () => {
  expect(shot.token).toBe('Safari 12:00:00 — Pricing')
  expect(labelFor({ id: '20261007-213005-000-Notes', app: 'Notes', title: '' })).toBe('Notes 21:30:05')
  expect(labelFor({ ...shot, app: 'X', title: 'a [b] ' + 'y'.repeat(80) })).toBe(`X 12:00:00 — a  b  ${'y'.repeat(41)}…`)
})

test('the model gets the screenshot path and the window text, cut when long', () => {
  const block = formatAppshot(shot, 'Plans\nPro $20')
  expect(block).toContain('<appshot app="Safari" window="Pricing" url="https://example.com/pricing">')
  expect(block).toContain('Screenshot: /nowhere/window.png')
  expect(block).toContain('Window text:\nPlans\nPro $20')
  expect(formatAppshot({ ...shot, isPasted: true }, '')).toContain('pasted into the message as an image')

  const long = formatAppshot({ ...shot, png: undefined }, 'x'.repeat(INLINE_CHARS + 5))
  expect(long).toContain('No screenshot')
  expect(long).toContain(`first ${INLINE_CHARS} of ${INLINE_CHARS + 5} characters`)
})

// Delivery times for the handoff tests: `now` and a minute before it.
const now = 1_791_544_404_104
const fresh = now - 60_000

test('a prompt claims the newest pasted, unsent captures its own appshots do not explain', () => {
  const candidates = [
    { id: '20261009-141000-000-Safari', isPasted: true, isDone: false, deliveredAt: fresh },
    { id: '20261009-141200-000-Notes', isPasted: true, isDone: false, deliveredAt: fresh },
    { id: '20261009-141100-000-Mail', isPasted: true, isDone: false, deliveredAt: fresh },
  ]
  expect(chooseHandoff(candidates, 1, 0, now)).toEqual(['20261009-141200-000-Notes'])
  expect(chooseHandoff(candidates, 3, 1, now)).toEqual(['20261009-141200-000-Notes', '20261009-141100-000-Mail'])
  expect(chooseHandoff(candidates, 5, 0, now)).toEqual([
    '20261009-141200-000-Notes',
    '20261009-141100-000-Mail',
    '20261009-141000-000-Safari',
  ])
})

test('no spare image claims nothing', () => {
  const candidates = [{ id: '20261009-141000-000-Safari', isPasted: true, isDone: false, deliveredAt: fresh }]
  expect(chooseHandoff(candidates, 1, 1, now)).toEqual([])
  expect(chooseHandoff(candidates, 1, 2, now)).toEqual([])
  expect(chooseHandoff(candidates, 0, 0, now)).toEqual([])
})

test('captures not pasted or already done are never claimed', () => {
  const candidates = [
    { id: '20261009-141300-000-Notes', isPasted: false, isDone: false, deliveredAt: fresh },
    { id: '20261009-141200-000-Mail', isPasted: true, isDone: true, deliveredAt: fresh },
    { id: '20261009-141100-000-Safari', isPasted: true, isDone: false, deliveredAt: fresh },
  ]
  expect(chooseHandoff(candidates, 3, 0, now)).toEqual(['20261009-141100-000-Safari'])
  expect(chooseHandoff(candidates.slice(0, 2), 2, 0, now)).toEqual([])
})

test('a capture pasted more than 30 minutes ago stays with the session that holds it', () => {
  const atTheEdge = { id: '20261009-141200-000-Notes', isPasted: true, isDone: false, deliveredAt: now - HANDOFF_WINDOW_MS }
  const tooOld = { id: '20261009-141300-000-Mail', isPasted: true, isDone: false, deliveredAt: now - HANDOFF_WINDOW_MS - 1 }
  const unmarked = { id: '20261009-141400-000-Safari', isPasted: true, isDone: false, deliveredAt: 0 }
  expect(HANDOFF_WINDOW_MS).toBe(30 * 60_000)
  expect(chooseHandoff([tooOld, atTheEdge, unmarked], 3, 0, now)).toEqual(['20261009-141200-000-Notes'])
})

test('a prompt with no appshot waiting passes through untouched', async ($, on) => {
  let seen: { text: string; context?: readonly string[] } | undefined
  on('prompt.submit', ($, e) => {
    seen = { text: e.text, context: e.context }
    return { text: e.text, context: e.context }
  })

  await $.prompt.submit({ text: 'plain question', wait: false, origin: { kind: 'composer' } })

  expect(seen?.text).toBe('plain question')
  expect(seen?.context).toBeUndefined()
})

// Who pastes a capture: the session it is addressed to, or one that stands in.

const DESKTOP = 'com.anthropic.claudefordesktop'
const stamp = (id: string, at: number, talkedAt: number, bundle: string | undefined = DESKTOP) => ({ id, at, talkedAt, bundle })

test('the session a capture is addressed to pastes it at once', () => {
  expect(chooseDeliverer({ me: 'A', target: 'A', createdAt: now, now, stamps: [] })).toBe('me')
})

test('a live addressed session is left to it; a deaf one is stood in for after eight seconds', () => {
  const stamps = [stamp('A', now - 1_000, now - 9_000), stamp('B', now, now - 50_000)]
  expect(chooseDeliverer({ me: 'B', target: 'A', createdAt: now - 500, now, stamps })).toBe('wait')
  expect(chooseDeliverer({ me: 'B', target: 'A', createdAt: now - DEAF_TARGET_WAIT_MS, now, stamps })).toBe('me')
})

test('a capture addressed to a session that is gone is pasted at once by the live session the person used last', () => {
  // A: a spare the desktop app threw away a minute ago. B and C are running; D is a spare that never got a message.
  const stamps = [
    stamp('A', now - 60_000, 0),
    stamp('B', now - 1_000, now - 300_000),
    stamp('C', now - 500, now - 20_000),
    stamp('D', now, 0),
  ]
  const ask = (me: string) => chooseDeliverer({ me, target: 'A', targetBundle: DESKTOP, createdAt: now - 400, now, stamps })
  expect(ask('C')).toBe('me')
  expect(ask('B')).toBe('other')
  expect(ask('D')).toBe('other')
})

test('a spare stands in when it is the only session running', () => {
  const stamps = [stamp('A', now - 60_000, now - 90_000), stamp('D', now, 0)]
  expect(chooseDeliverer({ me: 'D', target: 'A', createdAt: now - 400, now, stamps })).toBe('me')
})

test('with no address at all, the live session the person used last pastes', () => {
  const stamps = [stamp('B', now - 1_000, now - 300_000), stamp('C', now - 500, now - 20_000)]
  expect(chooseDeliverer({ me: 'C', createdAt: now, now, stamps })).toBe('me')
  expect(chooseDeliverer({ me: 'B', createdAt: now, now, stamps })).toBe('other')
})

test('a terminal session does not stand in for the desktop app, nor the reverse', () => {
  const stamps = [stamp('A', now - 60_000, now - 90_000), stamp('T', now, now - 1_000, 'com.googlecode.iterm2')]
  expect(chooseDeliverer({ me: 'T', target: 'A', targetBundle: DESKTOP, createdAt: now - 400, now, stamps })).toBe('wait')
  // The app the gone session drew in is read from its last sign of life when the capture did not record it.
  expect(chooseDeliverer({ me: 'T', target: 'A', createdAt: now - 400, now, stamps })).toBe('wait')
})

test('a session that left no sign of life gets three seconds first: it may run an earlier version', () => {
  const stamps = [stamp('B', now, now - 5_000)]
  expect(chooseDeliverer({ me: 'B', target: 'OLD', createdAt: now - 1_000, now, stamps })).toBe('wait')
  expect(chooseDeliverer({ me: 'B', target: 'OLD', createdAt: now - UNKNOWN_TARGET_WAIT_MS, now, stamps })).toBe('me')
})

test('a capture nobody delivered within a minute is never pasted late', () => {
  const stamps = [stamp('B', now, now - 5_000)]
  expect(chooseDeliverer({ me: 'B', target: 'A', createdAt: now - STAND_IN_MAX_AGE_MS - 1, now, stamps })).toBe('never')
  expect(ALIVE_MS).toBeGreaterThan(2 * STAMP_EVERY_MS)
})

test("the band's second list: pasted, unsent, within the half hour, and not this session's own", () => {
  const candidates = [
    { id: '20261009-141000-000-Safari', isPasted: true, isDone: false, deliveredAt: fresh },
    { id: '20261009-141200-000-Notes', isPasted: true, isDone: false, deliveredAt: fresh },
    { id: '20261009-141100-000-Mail', isPasted: true, isDone: true, deliveredAt: fresh },
    { id: '20261009-141300-000-Maps', isPasted: false, isDone: false, deliveredAt: fresh },
    { id: '20261009-141400-000-Old', isPasted: true, isDone: false, deliveredAt: now - HANDOFF_WINDOW_MS - 1 },
  ]
  expect(waitingElsewhere(candidates, [], now)).toEqual(['20261009-141200-000-Notes', '20261009-141000-000-Safari'])
  expect(waitingElsewhere(candidates, ['20261009-141200-000-Notes'], now)).toEqual(['20261009-141000-000-Safari'])
})

// The plugin itself, over a world in memory: files, the clock, the commands it runs.

const ROOT = '/home/.claude/appshots'
const START = 1_796_463_000_000
const BAND = {
  plugin: 'appshot-for-claude',
  surface: 'desktop',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

function world(on: On, me = 'ME') {
  const clock = mock.clock(on, { now: START })
  mock.env(on, { HOME: '/home', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' })
  const files = new Map<string, { text: string; mtimeMs: number }>()
  const runs: string[][] = []
  const toasts: string[] = []
  const sent: { text: string; context?: readonly string[] }[] = []
  const put = (path: string, value: unknown, mtimeMs = clock.now()) =>
    files.set(path, { text: typeof value === 'string' ? value : JSON.stringify(value), mtimeMs })
  const json = (path: string) => {
    const file = files.get(path)
    return file === undefined ? undefined : (JSON.parse(file.text) as Record<string, unknown>)
  }
  const missing = (path: string) => new Error(`ENOENT: ${path}`)

  on('session.id', () => ({ value: me }))
  on('session.cwd', () => ({ value: '/project' }))
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'appshot' } }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('ui.close', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => {
    sent.push({ text: e.text, context: e.context })
    return { text: e.text, context: e.context }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) || [...files.keys()].some(key => key.startsWith(`${e.path}/`)) }))
  on('fs.read', (_, e) => {
    const file = files.get(e.path)
    if (file === undefined) throw missing(e.path)
    return { value: file.text }
  })
  on('fs.write', (_, e) => {
    if (e.ifVersion === 0 && files.has(e.path)) return { value: { isSet: false, version: 1 } }
    put(e.path, e.text)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: 1 } }
  })
  on('fs.rename', (_, e) => {
    const file = files.get(e.from)
    if (file === undefined) throw missing(e.from)
    files.delete(e.from)
    files.set(e.to, file)
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    if (!files.delete(e.path)) throw missing(e.path)
    return { value: undefined }
  })
  on('fs.stat', (_, e) => {
    const file = files.get(e.path)
    if (file === undefined) throw missing(e.path)
    return { value: { kind: 'file', size: file.text.length, mtimeMs: file.mtimeMs, isLink: false } }
  })
  on('fs.list', (_, e) => {
    const kids = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }>()
    for (const [path, file] of files) {
      if (!path.startsWith(`${e.path}/`)) continue
      const [name = '', ...rest] = path.slice(e.path.length + 1).split('/')
      // As the engine lists: a file's own time, and none (0) for a folder.
      const isFile = rest.length === 0
      kids.set(name, { name, kind: isFile ? 'file' : 'dir', size: 0, mtimeMs: isFile ? file.mtimeMs : 0, isLink: false })
    }
    return { value: [...kids.values()] }
  })
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    const result = { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    // No compiler in a test: the plugin goes on without its hotkey helper.
    if (e.argv[0] === '/usr/bin/swiftc') return { value: { ...result, exitCode: 1, stderr: 'no compiler here' } }
    if (e.argv.includes('--paste')) return { value: { ...result, stdout: '{"event":"pasted","focused":true}\n' } }
    return { value: result }
  })

  // A capture as the helper leaves it, addressed to `target`.
  const capture = (id: string, fields: Record<string, unknown>) => {
    const dir = `${ROOT}/captures/${id}`
    put(`${dir}/window.txt`, 'Plans\nPro $20')
    put(`${dir}/meta.json`, {
      id, app: 'Safari', title: 'Pricing', txt: `${dir}/window.txt`, png: `${dir}/window.png`, chars: 13, createdAt: clock.now(), ...fields,
    })
    return dir
  }
  const pastes = () => runs.filter(argv => argv.includes('--paste')).length
  return { clock, files, put, json, capture, pastes, toasts, sent }
}

const STARTED = { cwd: '/', surface: 'desktop', isInteractive: true } as const
const typed = (text: string, attachments?: readonly { type: 'image' }[]) =>
  ({ text, wait: false, origin: { kind: 'composer' }, ...(attachments ? { attachments } : {}) }) as const

test('a session that only started is not where captures go; the one the person writes to is', async ($, on) => {
  const w = world(on)
  await $.session.start(STARTED)
  await w.clock.advance(2_100)

  // What a spare session of the desktop app does: it runs, and takes nothing.
  expect(w.json(`${ROOT}/active.json`)).toBeUndefined()
  expect(w.json(`${ROOT}/alive/ME.json`)).toMatchObject({ sessionId: 'ME', talkedAt: 0, bundle: DESKTOP })

  await $.prompt.submit(typed('hello'))
  await w.clock.settle()
  expect(w.json(`${ROOT}/active.json`)).toMatchObject({ sessionId: 'ME', bundle: DESKTOP })
  expect(w.json(`${ROOT}/alive/ME.json`)?.talkedAt).toBe(w.clock.now())
})

test('a capture addressed to a session that is gone is pasted by the one running, once', async ($, on) => {
  const w = world(on)
  // The spare that took the address before this version, thrown away a minute ago.
  w.put(`${ROOT}/alive/GONE.json`, { sessionId: 'GONE', talkedAt: 0, bundle: DESKTOP }, START - 60_000)
  await $.session.start(STARTED)
  await w.clock.advance(600)

  const dir = w.capture('20261205-130847-090-Safari', { target: 'GONE', targetBundle: DESKTOP })
  await w.clock.advance(600)

  expect(w.json(`${dir}/claim.json`)).toMatchObject({ sessionId: 'ME', as: 'stand-in' })
  expect(w.json(`${dir}/delivered.json`)).toMatchObject({ sessionId: 'ME', isPasted: true, isFocused: true, as: 'stand-in' })
  await w.clock.advance(3_000)
  expect(w.pastes()).toBe(1)

  // Its text is listed here and goes with the next message.
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Text', text: /going with your next message/ })).toBeDefined()
  await ui.unmount()
  await $.prompt.submit(typed('what does Pro cost?', [{ type: 'image' }]))
  expect(w.sent.at(-1)?.context?.[0]).toContain('<appshot app="Safari" window="Pricing">')
  expect(w.json(`${dir}/done.json`)).toMatchObject({ sessionId: 'ME', how: 'sent' })
})

test('a capture is left to the session it is addressed to while that one is alive, and to whoever claimed it', async ($, on) => {
  const w = world(on)
  w.put(`${ROOT}/alive/LIVE.json`, { sessionId: 'LIVE', talkedAt: START - 5_000, bundle: DESKTOP })
  await $.session.start(STARTED)
  await w.clock.advance(600)

  const dir = w.capture('20261205-131248-871-Safari', { target: 'LIVE', targetBundle: DESKTOP })
  await w.clock.advance(1_100)
  expect(w.json(`${dir}/claim.json`)).toBeUndefined()

  // LIVE picks it up; this session never pastes it, however long LIVE takes.
  w.put(`${dir}/claim.json`, { sessionId: 'LIVE', as: 'addressed' })
  await w.clock.advance(20_000)
  expect(w.pastes()).toBe(0)
})

test('a capture from a helper built before this version still gets a stand-in when its session is gone', async ($, on) => {
  const w = world(on)
  await $.session.start(STARTED)
  await w.clock.advance(600)

  // No time recorded, and addressed to a session that left no sign of life.
  const dir = w.capture('20261205-150000-000-Safari', { target: 'OLD', createdAt: undefined })
  await w.clock.advance(1_100)
  expect(w.json(`${dir}/claim.json`)).toBeUndefined()
  await w.clock.advance(3_000)
  expect(w.json(`${dir}/claim.json`)).toMatchObject({ sessionId: 'ME', as: 'stand-in' })
  expect(w.pastes()).toBe(1)
})

test('a capture this session first sees half-written is pasted once the helper finishes it', async ($, on) => {
  const w = world(on)
  await $.session.start(STARTED)
  await w.clock.advance(600)

  // The helper has made the folder and is still collecting the window's text.
  const id = '20261205-172621-772-Chrome'
  w.put(`${ROOT}/captures/${id}/window.txt`, 'Plans')
  await w.clock.advance(1_600)
  expect(w.pastes()).toBe(0)

  const dir = w.capture(id, { target: 'ME' })
  await w.clock.advance(600)
  expect(w.json(`${dir}/claim.json`)).toMatchObject({ sessionId: 'ME', as: 'addressed' })
  expect(w.pastes()).toBe(1)
})

test('a folder a dying helper left without its capture does not hold up the ones after it', async ($, on) => {
  const w = world(on)
  await $.session.start(STARTED)
  await w.clock.advance(600)

  w.put(`${ROOT}/captures/20261205-140000-000-Safari/window.txt`, 'half a capture')
  const dir = w.capture('20261205-140001-000-Safari', { target: 'ME' })
  await w.clock.advance(600)
  expect(w.pastes()).toBe(0) // the first may still be on its way

  // Ten seconds after this session first saw it, the first is given up.
  await w.clock.advance(10_600)
  expect(w.pastes()).toBe(1)
  expect(w.json(`${dir}/delivered.json`)).toMatchObject({ as: 'addressed' })
})

test('a capture another session pasted is listed here too, and its text goes with the message that carries its screenshot', async ($, on) => {
  const w = world(on)
  const dir = w.capture('20261205-131248-871-Safari', { target: 'OTHER', targetBundle: DESKTOP })
  w.put(`${dir}/claim.json`, { sessionId: 'OTHER', as: 'addressed' })
  w.put(`${dir}/delivered.json`, { sessionId: 'OTHER', isPasted: true, at: START - 5_000 })
  await $.session.start(STARTED)
  await w.clock.advance(600)

  const waiting = await $.ui.mount(BAND)
  expect(await waiting.find({ type: 'Text', text: /going with the message that carries its screenshot/ })).toBeDefined()
  expect(await waiting.find({ type: 'Text', text: /Safari 13:12:48 — Pricing/ })).toBeDefined()
  await waiting.unmount()
  expect(w.pastes()).toBe(0)

  // A message without the screenshot leaves it where it is.
  await $.prompt.submit(typed('something else'))
  expect(w.sent.at(-1)?.context).toBeUndefined()
  expect(w.json(`${dir}/done.json`)).toBeUndefined()

  // So does a notice the app injects, picture or not: the person did not type it.
  await $.prompt.submit({ ...typed('a notice', [{ type: 'image' }]), isMeta: true })
  expect(w.sent.at(-1)?.context).toBeUndefined()

  await $.prompt.submit(typed('what does Pro cost?', [{ type: 'image' }]))
  expect(w.sent.at(-1)?.context?.[0]).toContain('pasted into the message as an image')
  expect(w.json(`${dir}/done.json`)).toMatchObject({ sessionId: 'ME', how: 'sent' })

  await w.clock.advance(600)
  const after = await $.ui.mount(BAND)
  expect(await after.find({ type: 'Text', text: /Safari/ })).toBeUndefined()
  await after.unmount()
})
