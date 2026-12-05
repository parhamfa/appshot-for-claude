import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Appshot } from '../types'

import {
  HANDOFF_WINDOW_MS,
  STAMP_EVERY_MS,
  STAND_IN_MAX_AGE_MS,
  chooseDeliverer,
  chooseHandoff,
  formatAppshot,
  labelFor,
  waitingElsewhere,
} from './appshot-core'
import type { HandoffCandidate, Stamp } from './appshot-core'

// Press both Command keys anywhere on the Mac: a helper captures the front
// window (screenshot + accessibility text) into ~/.claude/appshots/captures,
// addressed to the session the person last sent a message from. That session
// pastes the screenshot into its composer and holds the text as a pending
// appshot, listed in a band above the composer with a "Show text" button
// each; the next prompt the person sends carries every pending text, and the
// band goes. Pressed over Claude itself, the hotkey takes the app used before
// Claude.
//
// Only a message the person sends (or /appshot) makes a session the address.
// The desktop app starts spare sessions on its own, before any message and
// with no conversation to show, and throws many away within seconds: a
// session that took the address at its start would take the captures with it.
//
// The addressed session can be gone all the same (closed, paused by the app).
// Every session leaves a sign of life in ~/.claude/appshots/alive, and when
// the addressed one has none, one other session stands in and pastes: see
// chooseDeliverer. A claim file, created by one session alone, keeps two from
// pasting the same capture.
//
// The session that pastes is often not the conversation in front (a spare, a
// stand-in, or the last one used while the person looks at another). The
// pasted screenshot marks where the text should go: a prompt carrying more
// images than its own pasted appshots claims the newest unsent captures
// pasted within the last half hour. Every desktop session lists those in its
// band too, so the conversation in front shows what its message will carry.

const pending = atom({ plugin: 'appshot-for-claude', key: 'pending' } as const, [])
const elsewhere = atom({ plugin: 'appshot-for-claude', key: 'elsewhere' } as const, [])
const shown = atom({ plugin: 'appshot-for-claude', key: 'shown' } as const, null)

// State outlives a reload: a value an earlier version of this mod stored
// under `pending` (null, one appshot) is read as a list all the same.
function asList(value: unknown): Appshot[] {
  if (Array.isArray(value)) return value as Appshot[]
  return value && typeof value === 'object' ? [value as Appshot] : []
}

const PERSON = new Set(['composer', 'sdk', 'bridge'])
const CLAUDE_DESKTOP = 'com.anthropic.claudefordesktop'
const TEXT_PANE = 'appshot-text'
const PANE_CHARS = 60_000
// A capture folder still without its meta.json after this long was left by a
// helper that died mid-capture: it is passed over, not waited on forever.
const INCOMPLETE_MS = 10_000

type Meta = Omit<Appshot, 'token'> & { target?: string; targetBundle?: string; createdAt?: number }
// Markers beside a capture's files, so every session sees where it went.
type Delivered = { sessionId?: string; isPasted?: boolean; at?: number }
type Done = { sessionId?: string; how?: 'sent' | 'removed' }

// Terminal apps by TERM_PROGRAM, to bring the right one forward on capture.
const TERMINALS: Record<string, string> = {
  Apple_Terminal: 'com.apple.Terminal',
  'iTerm.app': 'com.googlecode.iterm2',
  ghostty: 'com.mitchellh.ghostty',
  WezTerm: 'com.github.wez.wezterm',
  vscode: 'com.microsoft.VSCode',
}

// Module values; a reload starts them over, which is fine for all of them.
const s = {
  root: '',
  sessionId: '',
  bundle: undefined as string | undefined,
  hasBundle: false,
  // When the person last sent this session a message; 0 in a spare.
  talkedAt: 0,
  lastSeen: '',
  incomplete: new Map<string, number>(),
  isHost: false,
  isPolling: false,
  helperState: 'starting',
  hasWarned: false,
  // Captures seen and not yet picked up by any session, this one included.
  undelivered: new Map<string, Meta>(),
  // What is known of the newest captures, for the band: read once, kept.
  recent: new Map<string, { meta?: Meta; delivered?: Delivered; isOver?: boolean; seenAt?: number }>(),
}

function captures() {
  return `${s.root}/captures`
}
function alive() {
  return `${s.root}/alive`
}
function binary() {
  return `${s.root}/bin/appshot-helper`
}

// A prompt can arrive before session.start has finished; every hook that
// needs the paths fills them first.
async function ready($: EngineInterface) {
  if (!s.root) s.root = `${await $.env.get('HOME')}/.claude/appshots`
  if (!s.sessionId) s.sessionId = await $.session.id()
  if (!s.hasBundle) {
    const entrypoint = await $.env.get('CLAUDE_CODE_ENTRYPOINT')
    const terminal = await $.env.get('TERM_PROGRAM')
    s.bundle = entrypoint === 'claude-desktop' ? CLAUDE_DESKTOP : terminal === undefined ? undefined : TERMINALS[terminal]
    s.hasBundle = true
  }
}

async function readJson<T>($: EngineInterface, path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await $.fs.read(path)) as T
  } catch {
    return undefined
  }
}

async function writeMarker($: EngineInterface, id: string, name: string, fields: Record<string, unknown>) {
  const dir = `${captures()}/${id}`
  try {
    if (!(await $.fs.exists(dir))) return // pruned; writing would bring it back
    await $.fs.write(`${dir}/${name}`, JSON.stringify({ sessionId: s.sessionId, ...fields, at: await $.clock.now() }))
  } catch {
    // A marker is a hint; the capture works without it.
  }
}

// The capture's text went with a message, or the person dropped it.
async function markDone($: EngineInterface, id: string, how: 'sent' | 'removed') {
  await writeMarker($, id, 'done.json', { how })
}

// This session's sign of life, rewritten every two seconds: the file's date
// says it is running, its content who it is. Written aside and moved into
// place, so a reader never finds it half written.
async function writeStamp($: EngineInterface) {
  try {
    await ready($)
    // A spare the app hands to a conversation may take a new id then.
    const id = await $.session.id()
    if (id !== s.sessionId) {
      const old = s.sessionId
      s.sessionId = id
      void $.fs.remove(`${alive()}/${old}.json`).catch(() => undefined)
    }
    const [cwd, surfaces, now] = await Promise.all([
      $.session.cwd().catch(() => undefined),
      $.session.surfaces().catch(() => undefined),
      $.clock.now(),
    ])
    const body = { sessionId: s.sessionId, at: now, talkedAt: s.talkedAt, bundle: s.bundle, cwd, surfaces }
    const aside = `${alive()}/${s.sessionId}.tmp`
    await $.fs.write(aside, JSON.stringify(body))
    await $.fs.rename(aside, `${alive()}/${s.sessionId}.json`)
  } catch {
    // Missed once; the next one is two seconds away.
  }
}

// Every session's sign of life. This one is alive by definition.
async function readStamps($: EngineInterface, now: number): Promise<Stamp[]> {
  const own: Stamp = { id: s.sessionId, at: now, talkedAt: s.talkedAt, bundle: s.bundle }
  try {
    const files = (await $.fs.list(alive())).filter(entry => entry.kind === 'file' && entry.name.endsWith('.json'))
    const others = await Promise.all(files.map(async (entry): Promise<Stamp> => {
      const body = await readJson<{ at?: number; talkedAt?: number; bundle?: string }>($, `${alive()}/${entry.name}`)
      return {
        id: entry.name.slice(0, -'.json'.length),
        at: Math.max(entry.mtimeMs, body?.at ?? 0),
        talkedAt: body?.talkedAt ?? 0,
        bundle: body?.bundle,
      }
    }))
    return [...others.filter(stamp => stamp.id !== s.sessionId), own]
  } catch {
    return [own]
  }
}

// The person sent this session a message, or ran /appshot in it: captures
// are addressed here from now on.
async function markActive($: EngineInterface) {
  await ready($)
  const [cwd, now] = await Promise.all([$.session.cwd(), $.clock.now()])
  s.talkedAt = now
  await $.fs.write(`${s.root}/active.json`, JSON.stringify({ sessionId: s.sessionId, cwd, bundle: s.bundle, at: now }))
  await writeStamp($)
}

async function ensureBinary($: EngineInterface): Promise<boolean> {
  const source = `${$.plugin.root}/helper/appshot-helper.swift`
  if (await $.fs.exists(binary())) {
    const [built, written] = await Promise.all([$.fs.stat(binary()), $.fs.stat(source)])
    if (built.mtimeMs >= written.mtimeMs) return true
  }
  s.helperState = 'compiling the helper'
  // Several sessions may compile at once: build aside, then move into place.
  const scratch = `${binary()}.${s.sessionId}`
  await $.process.run(['/bin/mkdir', '-p', `${s.root}/bin`])
  const built = await $.process.run(['/usr/bin/swiftc', '-O', source, '-o', scratch], { timeoutMs: 300_000 })
  if (built.exitCode !== 0) {
    s.helperState = `compile failed: ${built.stderr.slice(0, 400)}`
    $.ui.toast('Appshot: the helper did not compile; run /appshot for details')
    return false
  }
  await $.process.run(['/bin/mv', '-f', scratch, binary()])
  return true
}

function onHelperLine($: EngineInterface, line: string) {
  let event: Record<string, unknown>
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  if (event.event === 'busy' || event.event === 'waiting') {
    s.isHost = false
    s.helperState = event.event === 'waiting'
      ? 'another session hosts the hotkey; this one takes over if that one goes away'
      : 'another session hosts the hotkey'
  } else if (event.event === 'ready') {
    s.isHost = true
    const missing = [
      event.accessibility === false || event.hotkey === false ? 'Accessibility' : '',
      event.screenRecording === false ? 'Screen Recording' : '',
    ].filter(Boolean)
    s.helperState = missing.length
      ? `listening, but missing ${missing.join(' and ')} permission`
      : 'listening for both Command keys'
    if (missing.length && !s.hasWarned) {
      s.hasWarned = true
      $.ui.toast(
        `Appshot: allow Claude under System Settings → Privacy & Security → ${missing.join(' and ')}`,
        { timeoutMs: 12_000 },
      )
    }
  } else if (event.event === 'error' && event.reason === 'text-timeout') {
    $.ui.toast('Appshot: that app did not answer for its text; using the screenshot alone')
  } else if (event.event === 'error' && event.reason === 'no-window') {
    $.ui.toast('Appshot: press both ⌘ keys over the window you want; Claude skips its own window')
  } else if (event.event === 'error') {
    $.ui.log(`appshot: ${String(event.reason)}`, { to: 'debug' })
  }
}

// One helper per machine holds the hotkey. Every session starts its own: the
// first takes the hotkey, the others wait in line inside the helper and take
// over within half a second of its holder going away. A helper that ends is
// started again (one built before the waiting line ends at once, with code 3).
function runHelper($: EngineInterface) {
  void (async () => {
    let code: number | null = null
    try {
      const child = $.process.spawn({ argv: [binary(), '--root', s.root, '--skip-bundle', CLAUDE_DESKTOP] })
      let buffer = ''
      for await (const piece of child) {
        if (piece.stream === 'stderr') {
          $.ui.log(`appshot helper: ${piece.text.trim()}`, { to: 'debug' })
          continue
        }
        buffer += piece.text
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) onHelperLine($, line)
      }
      code = (await child.result).code
    } catch (error) {
      s.helperState = `helper failed: ${String(error)}`
    }
    s.isHost = false
    $.clock.after(code === 3 ? 15_000 : 5_000, () => runHelper($))
  })()
}

// Brings the app this session draws in forward; answers its bundle id.
async function bringForward($: EngineInterface): Promise<string | undefined> {
  await ready($)
  if (s.bundle !== undefined) await $.process.run(['/usr/bin/open', '-b', s.bundle])
  return s.bundle
}

// The desktop app attaches a pasted image natively: the helper focuses the
// composer, pastes the screenshot, then restores the clipboard. `isFocused`
// is false when the helper could not find the prompt box to put the cursor in.
async function pasteImage($: EngineInterface, png: string): Promise<{ isPasted: boolean; isFocused?: boolean }> {
  const ran = await $.process.run([binary(), '--paste', png, '--expect-bundle', CLAUDE_DESKTOP], { timeoutMs: 12_000 })
  $.ui.log(`appshot: paste: ${ran.stdout.trim()}`, { to: 'debug' })
  let isFocused: boolean | undefined
  try {
    const said = JSON.parse(ran.stdout.trim().split('\n').at(-1) ?? '') as { focused?: unknown }
    if (typeof said.focused === 'boolean') isFocused = said.focused
  } catch {
    // An older helper, or none: nothing known about the focus.
  }
  return { isPasted: ran.exitCode === 0, isFocused }
}

function shotFor(meta: Meta): Appshot {
  const { id, app, title, txt, png, url, chars } = meta
  return { id, app, title, txt, png, url, chars, token: labelFor(meta) }
}

// Pastes the capture and lists it in this session's band. Only the session
// that creates the claim file goes on, so no capture is pasted twice.
async function deliver($: EngineInterface, meta: Meta, as: 'addressed' | 'stand-in') {
  const dir = `${captures()}/${meta.id}`
  try {
    const now = await $.clock.now()
    const claim = await $.fs.write(`${dir}/claim.json`, JSON.stringify({ sessionId: s.sessionId, as, at: now }), { ifVersion: 0 })
    if (!claim.isSet) return
  } catch {
    return // the folder is gone, or another session is at it
  }
  const shot = shotFor(meta)

  const bundle = await bringForward($)
  let isFocused: boolean | undefined
  if (bundle === CLAUDE_DESKTOP && meta.png !== undefined) {
    const pasted = await pasteImage($, meta.png)
    shot.isPasted = pasted.isPasted
    isFocused = pasted.isFocused
  } else {
    shot.isPasted = false
  }
  await writeMarker($, shot.id, 'delivered.json', { isPasted: shot.isPasted, isFocused, as })
  await update($, pending, list => [...asList(list), shot].slice(-10))
  // No toast when all went well: the pasted screenshot and the band say it all.
  if (shot.isPasted && isFocused === false) {
    $.ui.toast("Appshot: could not find Claude's prompt box. If the screenshot is not there, click in the box and press both ⌘ keys again.", { timeoutMs: 10_000 })
  }
}

// Which of the captures nobody has picked up this session pastes now.
async function settle($: EngineInterface, now: number) {
  if (s.undelivered.size === 0) return
  let stamps: Stamp[] | undefined
  for (const [id, meta] of [...s.undelivered]) {
    const dir = `${captures()}/${id}`
    const [isClaimed, isDelivered, isDone] = await Promise.all([
      $.fs.exists(`${dir}/claim.json`),
      $.fs.exists(`${dir}/delivered.json`),
      $.fs.exists(`${dir}/done.json`),
    ])
    if (isClaimed || isDelivered || isDone) {
      s.undelivered.delete(id)
      continue
    }
    if (meta.target !== s.sessionId) stamps ??= await readStamps($, now)
    const verdict = chooseDeliverer({
      me: s.sessionId,
      target: meta.target,
      targetBundle: meta.targetBundle,
      createdAt: meta.createdAt ?? now,
      now,
      stamps: stamps ?? [],
    })
    if (verdict === 'never') s.undelivered.delete(id)
    if (verdict !== 'me') continue
    s.undelivered.delete(id)
    await deliver($, meta, meta.target === s.sessionId ? 'addressed' : 'stand-in')
  }
}

// The band's second list: captures whose screenshot sits in a prompt box,
// pasted by another session, and whose text no message has taken yet. Read
// from the capture folders, so every desktop session shows the same.
async function refreshElsewhere($: EngineInterface, names: readonly string[], now: number) {
  if (s.bundle !== CLAUDE_DESKTOP) return
  const newest = names.slice(-10)
  for (const id of [...s.recent.keys()]) if (!newest.includes(id)) s.recent.delete(id)

  const candidates: HandoffCandidate[] = []
  for (const id of newest) {
    const known = s.recent.get(id) ?? {}
    s.recent.set(id, known)
    if (known.isOver) continue
    const dir = `${captures()}/${id}`
    known.meta ??= await readJson<Meta>($, `${dir}/meta.json`)
    if (known.meta === undefined) continue
    // A helper built before 0.2.0 records no time: count from the first sighting.
    known.seenAt ??= now
    if (now - (known.meta.createdAt ?? known.seenAt) > HANDOFF_WINDOW_MS + STAND_IN_MAX_AGE_MS || (await $.fs.exists(`${dir}/done.json`))) {
      known.isOver = true
      continue
    }
    known.delivered ??= await readJson<Delivered>($, `${dir}/delivered.json`)
    if (known.delivered === undefined) continue
    candidates.push({ id, isPasted: known.delivered.isPasted === true, isDone: false, deliveredAt: known.delivered.at ?? 0 })
  }

  const own = asList(await read($, pending)).map(shot => shot.id)
  const ids = waitingElsewhere(candidates, own, now)
  const listed = asList(await read($, elsewhere)).map(shot => shot.id)
  if (ids.join('\n') === listed.join('\n')) return
  await update($, elsewhere, () => ids.flatMap(id => {
    const meta = s.recent.get(id)?.meta
    return meta === undefined ? [] : [{ ...shotFor(meta), isPasted: true }]
  }))
  const open = await read($, shown)
  if (open !== null && !ids.includes(open) && !own.includes(open)) void $.ui.close({ id: TEXT_PANE })
}

async function poll($: EngineInterface) {
  if (s.isPolling || !(await $.fs.exists(captures()))) return
  s.isPolling = true
  try {
    const folders = (await $.fs.list(captures())).filter(entry => entry.kind === 'dir')
    const names = folders.map(entry => entry.name).sort()
    const now = await $.clock.now()
    for (const name of names) {
      if (name <= s.lastSeen) continue
      const meta = await readJson<Meta>($, `${captures()}/${name}/meta.json`)
      if (meta === undefined) {
        // The helper is still at it, or died at it. A listing gives a folder
        // no time of its own, so the wait counts from this session's first
        // sight of the folder.
        const since = s.incomplete.get(name) ?? now
        s.incomplete.set(name, since)
        if (now - since <= INCOMPLETE_MS) break // still being written
        s.incomplete.delete(name)
        s.lastSeen = name // abandoned mid-capture
        continue
      }
      s.incomplete.delete(name)
      s.lastSeen = name
      if (await $.fs.exists(`${captures()}/${name}/done.json`)) continue // already went with a message
      // A helper built before 0.2.0 records no time: its capture ages from now.
      s.undelivered.set(name, meta.createdAt === undefined ? { ...meta, createdAt: now } : meta)
    }
    await settle($, now)

    // A waiting appshot that went with a message in another session, or was
    // removed there, leaves this band. Nothing to read when nothing waits.
    for (const shot of asList(await read($, pending))) {
      const done = await readJson<Done>($, `${captures()}/${shot.id}/done.json`)
      if (done === undefined || done.sessionId === s.sessionId) continue
      await update($, pending, all => asList(all).filter(one => one.id !== shot.id))
      if ((await read($, shown)) === shot.id) void $.ui.close({ id: TEXT_PANE })
      $.ui.toast(done.how === 'removed'
        ? `${shot.app} appshot was removed in another session`
        : `${shot.app} appshot went with your message in another session`)
    }
    await refreshElsewhere($, names, now)
  } finally {
    s.isPolling = false
  }
}

async function contextFor($: EngineInterface, shot: Appshot): Promise<string> {
  let text = ''
  try {
    text = await $.fs.read(shot.txt)
  } catch {
    text = '(the window text file could not be read inline; open it with the Read tool)'
  }
  return formatAppshot(shot, text)
}

// Captures another session holds whose screenshots this prompt carries: of
// the newest ten, the unsent ones pasted within the window, one per image the
// prompt's own appshots leave unexplained.
async function claimHandoff($: EngineInterface, own: readonly Appshot[], images: number, ownPasted: number): Promise<Appshot[]> {
  const names = (await $.fs.list(captures()))
    .filter(entry => entry.kind === 'dir' && !own.some(shot => shot.id === entry.name))
    .map(entry => entry.name)
    .sort()
    .reverse()
    .slice(0, 10)
  const metas = new Map<string, Meta>()
  const found = await Promise.all(names.map(async (id): Promise<HandoffCandidate | undefined> => {
    const dir = `${captures()}/${id}`
    const [meta, delivered, isDone] = await Promise.all([
      readJson<Meta>($, `${dir}/meta.json`),
      readJson<Delivered>($, `${dir}/delivered.json`),
      $.fs.exists(`${dir}/done.json`),
    ])
    if (meta === undefined || delivered === undefined) return undefined
    metas.set(id, meta)
    return { id, isPasted: delivered.isPasted === true, isDone, deliveredAt: delivered.at ?? 0 }
  }))
  const candidates = found.filter((one): one is HandoffCandidate => one !== undefined)
  const now = await $.clock.now()
  return chooseHandoff(candidates, images, ownPasted, now).flatMap(id => {
    const meta = metas.get(id)
    return meta === undefined ? [] : [{ ...shotFor(meta), isPasted: true }]
  })
}

// "2 image, 1 document", for the debug log.
function countByType(items: readonly { type: string }[]): string {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.type, (counts.get(item.type) ?? 0) + 1)
  return counts.size === 0 ? 'none' : [...counts].map(([type, count]) => `${count} ${type}`).join(', ')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await ready($)
    await $.command.register({
      name: 'appshot',
      description: 'Send appshots (both Command keys) to this session, and show the helper status',
    })

    if (await $.fs.exists(captures())) {
      const names = (await $.fs.list(captures())).map(entry => entry.name).sort()
      s.lastSeen = names.at(-1) ?? ''
    }
    // Not the address yet: this may be a spare session the app started on its
    // own. A message from the person, or /appshot, makes it the address.
    void (async () => {
      await writeStamp($)
      if (!(await ensureBinary($))) return
      runHelper($)
      // Captures older than a week are dropped, and signs of life older than a day.
      await $.process.run(['/usr/bin/find', captures(), '-mindepth', '1', '-maxdepth', '1', '-mtime', '+7', '-exec', '/bin/rm', '-rf', '{}', '+'])
      await $.process.run(['/usr/bin/find', alive(), '-mindepth', '1', '-maxdepth', '1', '-type', 'f', '-mtime', '+1', '-delete'])
    })()
    $.clock.every(500, () => void poll($))
    $.clock.every(STAMP_EVERY_MS, () => void writeStamp($))

    return next(e)
  })

  // Every pending appshot rides the next prompt the person types, then is
  // done with. Images beyond its own pasted appshots claim captures another
  // session holds: they were pasted here, so their text goes here too.
  on('prompt.submit', async ($, e, next) => {
    // A prompt the person did not type (the app's own notices) carries nothing
    // and changes nothing.
    if (!PERSON.has(e.origin.kind) || e.isMeta) return next(e)
    await ready($)
    void markActive($).catch(() => undefined)
    const attachments = e.attachments ?? []
    $.ui.log(`appshot: prompt attachments: ${countByType(attachments)}`, { to: 'debug' })

    const own = asList(await read($, pending))
    const blocks: string[] = []
    if (own.length > 0) {
      await update($, pending, () => [])
      void $.ui.close({ id: TEXT_PANE })
      blocks.push(...(await Promise.all(own.map(shot => contextFor($, shot)))))
      await Promise.all(own.map(shot => markDone($, shot.id, 'sent')))
    }

    const images = attachments.filter(item => item.type === 'image').length
    const ownPasted = own.filter(shot => shot.isPasted).length
    if (images > ownPasted && (await $.fs.exists(captures()))) {
      const claimed = await claimHandoff($, own, images, ownPasted).catch((error: unknown) => {
        $.ui.log(`appshot: handoff: ${String(error)}`, { to: 'debug' })
        return []
      })
      for (const shot of claimed) {
        blocks.push(await contextFor($, shot))
        await markDone($, shot.id, 'sent')
      }
      if (claimed.length > 0) {
        await update($, elsewhere, all => asList(all).filter(one => !claimed.some(shot => shot.id === one.id)))
        $.ui.toast(`Appshot: ${claimed.map(shot => shot.token).join('; ')} came with this message`)
      }
    }

    if (blocks.length === 0) return next(e)
    return next({ ...e, context: [...(e.context ?? []), ...blocks] })
  }).catch(($, e, next) => next(e)) // never hold up the person's message

  // Above the composer while appshots wait: one row each, Show text, Remove.
  // First the ones this session received, then the ones pasted from another.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const own = asList(await read($, pending))
    const others = asList(await read($, elsewhere)).filter(shot => !own.some(one => one.id === shot.id))
    if ((own.length === 0 && others.length === 0) || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const row = (shot: Appshot, isOwn: boolean) => (
      <Box key={`row-${shot.id}`} gap={1}>
        <Text wrap="truncate-end">
          {shot.token} · {shot.chars.toLocaleString('en-US')} chars
        </Text>
        <Button
          key={`show-${shot.id}`}
          label="Show text"
          onPress={async () => {
            await update($, shown, () => shot.id)
            await $.ui.open({ id: TEXT_PANE, title: `Appshot: ${shot.app}`, closeOnEscape: true })
          }}
        />
        <Button
          key={`remove-${shot.id}`}
          label="Remove"
          dimColor
          onPress={async () => {
            // Each list is named outright: the engine reads which state a module writes from its source.
            if (isOwn) await update($, pending, all => asList(all).filter(one => one.id !== shot.id))
            else await update($, elsewhere, all => asList(all).filter(one => one.id !== shot.id))
            await markDone($, shot.id, 'removed')
            if ((await read($, shown)) === shot.id) void $.ui.close({ id: TEXT_PANE })
            $.ui.toast(`${shot.app} appshot text dropped; delete its pasted screenshot too if you do not want it sent`)
          }}
        />
      </Box>
    )
    return (
      <Box flexDirection="column">
        {own.length > 0 && (
          <Text dimColor>
            {own.length === 1 ? 'Appshot going with your next message:' : `${own.length} appshots going with your next message:`}
          </Text>
        )}
        {own.map(shot => row(shot, true))}
        {others.length > 0 && (
          <Text dimColor>
            {others.length === 1
              ? 'Appshot going with the message that carries its screenshot:'
              : `${others.length} appshots going with the messages that carry their screenshots:`}
          </Text>
        )}
        {others.map(shot => row(shot, false))}
      </Box>
    )
  })

  // The pane: the text the model will read for the chosen waiting appshot.
  on('ui.render', { component: 'Pane', requestId: TEXT_PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const id = await read($, shown)
    const shot = [...asList(await read($, pending)), ...asList(await read($, elsewhere))].find(one => one.id === id)
    if (shot === undefined) return <Text dimColor>No appshot waiting.</Text>
    let text = ''
    try {
      text = await $.fs.read(shot.txt)
    } catch {
      text = `(the text file is gone: ${shot.txt})`
    }
    const isCut = text.length > PANE_CHARS
    return (
      <Box flexDirection="column" gap={1}>
        <Text dimColor>
          {shot.token} · {shot.chars.toLocaleString('en-US')} characters · {shot.txt}
        </Text>
        <Text wrap="wrap">{isCut ? text.slice(0, PANE_CHARS) : text}</Text>
        {isCut && <Text dimColor>… {text.length - PANE_CHARS} more characters in the file.</Text>}
      </Box>
    )
  })

  on('command.run', { command: 'appshot' }, async $ => {
    await markActive($)
    const list = asList(await read($, pending))
    const others = asList(await read($, elsewhere))
    const manifest = await readJson<{ version?: string }>($, `${$.plugin.root}/.claude-plugin/plugin.json`)
    return {
      text: [
        ...(manifest?.version === undefined ? [] : [`Appshot ${manifest.version}.`]),
        'Appshots now go to this session (the session you last sent a message from gets them; if it is gone, another running session pastes for it).',
        `Helper: ${s.helperState}${s.isHost ? ' (hosted by this session)' : ''}.`,
        list.length === 0 ? 'No appshot waiting here.' : `Waiting for your next message: ${list.map(shot => shot.token).join('; ')}.`,
        ...(others.length === 0 ? [] : [`Waiting for the message that carries its screenshot: ${others.map(shot => shot.token).join('; ')}.`]),
        `Captures live in ${captures()}.`,
      ].join('\n'),
    }
  })

  on('session.end', async ($, e, next) => {
    try {
      const active = JSON.parse(await $.fs.read(`${s.root}/active.json`)) as { sessionId?: string }
      if (active.sessionId === s.sessionId) await $.fs.write(`${s.root}/active.json`, '{}')
    } catch {
      // No active session recorded.
    }
    await $.fs.remove(`${alive()}/${s.sessionId}.json`).catch(() => undefined)
    return next(e)
  })
}
