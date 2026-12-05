import type { Appshot } from '../types'

export const INLINE_CHARS = 90_000

// The band's label for a capture: app, time and a short title.
export function labelFor(shot: Pick<Appshot, 'id' | 'app' | 'title'>): string {
  const clean = shot.title.replace(/[\[\]\n]/g, ' ').trim()
  const short = clean.length > 48 ? `${clean.slice(0, 47)}…` : clean
  const time = `${shot.id.slice(9, 11)}:${shot.id.slice(11, 13)}:${shot.id.slice(13, 15)}`
  return `${shot.app} ${time}${short ? ` — ${short}` : ''}`
}

// The block the model reads beside the prompt.
export function formatAppshot(shot: Appshot, text: string): string {
  const isCut = text.length > INLINE_CHARS
  return [
    `<appshot app="${shot.app}" window="${shot.title}"${shot.url ? ` url="${shot.url}"` : ''}>`,
    'The user captured this window with the Appshot hotkey and attached it to their message.',
    shot.png === undefined
      ? 'No screenshot: Screen Recording permission is missing for Claude.'
      : shot.isPasted
        ? `Screenshot: ${shot.png} (pasted into the message as an image; if no image came with it, view it with the Read tool)`
        : `Screenshot: ${shot.png} (view it with the Read tool before answering)`,
    shot.chars === 0
      ? 'The app exposes no text to accessibility: the screenshot is all there is.'
      : `Full window text, from the accessibility tree, including content scrolled out of view: ${shot.txt}`,
    isCut ? `Window text (first ${INLINE_CHARS} of ${text.length} characters):` : 'Window text:',
    isCut ? text.slice(0, INLINE_CHARS) : text,
    '</appshot>',
  ].join('\n')
}

export type HandoffCandidate = { id: string; isPasted: boolean; isDone: boolean; deliveredAt: number }

/** How long after its screenshot was pasted a capture can go with another session's message. */
export const HANDOFF_WINDOW_MS = 30 * 60_000

// Ids start with the capture time (YYYYMMDD-HHMMSS-mmm), so string order is time order.
function newestFirst(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0
}

/** The captures whose screenshot sits in a prompt box and whose text no message has taken yet, newest first: pasted, undone, delivered within the window before `now`, and not among `ownIds` (the ones this session lists as its own). */
export function waitingElsewhere(candidates: readonly HandoffCandidate[], ownIds: readonly string[], now: number): string[] {
  return candidates
    .filter(one => one.isPasted && !one.isDone && now - one.deliveredAt <= HANDOFF_WINDOW_MS && !ownIds.includes(one.id))
    .map(one => one.id)
    .sort(newestFirst)
}

/** Which waiting captures a prompt carrying `imageCount` images claims: the newest pasted, undone ones delivered within the window before `now`, as many as the images not already accounted for by the session's own pasted captures. */
export function chooseHandoff(candidates: readonly HandoffCandidate[], imageCount: number, ownPastedCount: number, now: number): string[] {
  const spare = Math.max(0, imageCount - ownPastedCount)
  return waitingElsewhere(candidates, [], now).slice(0, spare)
}

/** A running session's sign of life: when it last wrote one, when the person last sent it a message (0: never, as in a spare session the desktop app started on its own), and the app it draws in. */
export type Stamp = { id: string; at: number; talkedAt: number; bundle?: string }

/** A session writes its stamp this often. */
export const STAMP_EVERY_MS = 2_000
/** A session whose stamp is older than this is gone: closed, paused by the app, or a spare thrown away. */
export const ALIVE_MS = 6_000
/** A target that left no stamp at all may run an earlier version of the plugin: it is given this long to paste before another session does. */
export const UNKNOWN_TARGET_WAIT_MS = 3_000
/** A target that is alive but has not picked the capture up after this long is stood in for. */
export const DEAF_TARGET_WAIT_MS = 8_000
/** A capture nobody delivered within this long stays on disk and is not pasted late. */
export const STAND_IN_MAX_AGE_MS = 60_000

export type DeliveryQuestion = {
  /** The session asking. */
  me: string
  /** The session the capture is addressed to: the one the person last sent a message from. */
  target?: string
  /** The app that session draws in, when the capture recorded it. */
  targetBundle?: string
  createdAt: number
  now: number
  stamps: readonly Stamp[]
}

/**
 * Whether the asking session pastes a capture now. The addressed session does,
 * at once. When that session is gone, one other stands in for it, the same in
 * every session's reckoning: the live session drawing in the same app that the
 * person used last. 'wait': not yet, ask again. 'other': another session's to
 * deliver, ask again in case it goes away. 'never': too old to paste.
 */
export function chooseDeliverer(q: DeliveryQuestion): 'me' | 'wait' | 'other' | 'never' {
  if (q.target === q.me) return 'me'
  const age = q.now - q.createdAt
  if (age > STAND_IN_MAX_AGE_MS) return 'never'

  const isAlive = (stamp: Stamp) => q.now - stamp.at <= ALIVE_MS
  const targetStamp = q.target === undefined ? undefined : q.stamps.find(stamp => stamp.id === q.target)
  if (q.target !== undefined) {
    if (targetStamp === undefined && age < UNKNOWN_TARGET_WAIT_MS) return 'wait'
    if (targetStamp !== undefined && isAlive(targetStamp) && age < DEAF_TARGET_WAIT_MS) return 'wait'
  }

  // A terminal session cannot paste into the desktop app, nor the reverse:
  // only a session in the same app stands in, when the app is known.
  const bundle = q.targetBundle ?? targetStamp?.bundle
  const able = q.stamps.filter(stamp => stamp.id !== q.target && isAlive(stamp) && (bundle === undefined || stamp.bundle === bundle))
  if (able.length === 0) return 'wait'
  const pick = able.reduce((best, stamp) =>
    stamp.talkedAt > best.talkedAt || (stamp.talkedAt === best.talkedAt && stamp.id < best.id) ? stamp : best)
  return pick.id === q.me ? 'me' : 'other'
}
