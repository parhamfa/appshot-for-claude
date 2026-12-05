export type Appshot = {
  id: string
  app: string
  title: string
  txt: string
  png?: string
  /** The screenshot was pasted into the prompt box as an image. */
  isPasted?: boolean
  url?: string
  chars: number
  /** The label the band shows: "Safari 22:04:34 — Pricing". */
  token: string
}

declare module 'claude-code' {
  interface PluginState {
    'appshot-for-claude': {
      /** Captures this session received: their text goes with its next message. */
      pending: Appshot[]
      /** Captures another session pasted and no message has taken yet: their text goes with the message that carries the screenshot. */
      elsewhere: Appshot[]
      shown: string | null
    }
  }
}
