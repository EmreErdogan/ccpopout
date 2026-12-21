import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionMessage, ToolUseSummary } from 'claude-code'
import type { SidePane } from '../types'

const turnIndex = atom({ plugin: 'ccpopout', key: 'turnIndex' } as const, 0)
const isPromptExpanded = atom({ plugin: 'ccpopout', key: 'isPromptExpanded' } as const, false)
const scrollRows = atom({ plugin: 'ccpopout', key: 'scrollRows' } as const, 0)
/** The item under the cursor: its place among the turn's replies and tool calls. */
const cursorItem = atom({ plugin: 'ccpopout', key: 'cursorItem' } as const, 0)
/** A line in the rule for a moment: what `c` copied. */
const notice = atom({ plugin: 'ccpopout', key: 'notice' } as const, '')
/** The clean view of the turns: tool calls hidden, Claude's words alone. */
const isClean = atom({ plugin: 'ccpopout', key: 'isClean' } as const, false)
const isHelpShown = atom({ plugin: 'ccpopout', key: 'isHelpShown' } as const, false)
const turnOpen = { plugin: 'ccpopout', key: 'turnOpen' } as const
const sidePane = atom({ plugin: 'ccpopout', key: 'sidePane' } as const, null as SidePane | null)

const PANE = 'popout'
const MAX_TEXT = 20000
/** Most lines one unfolded tool result shows; the rest is counted, not drawn. */
const MAX_BODY_LINES = 300
/** The pane's wanted height; the layout grants what it spares (a third, fullscreen). */
const WANTED_ROWS = 200
const HEADER_BG = 'userMessageBackground'
/** The color of a tool call's mark and name. */
const TOOL_COLOR = 'blue'
/** Nav row, prompt row, rule: the rows above the scrolling window. */
const HEADER_ROWS = 3
/** Most rows of the message a docked pane's header shows; `e` shows it whole. */
const TITLE_ROWS = 2
/** Below this many rows a pane's header keeps to one row of the message. */
const ROOMY_ROWS = 16
/** The turns program a multiplexer's pane runs, under the plugin's root. */
const TUI = 'tui/popout.mjs'
/** From this many columns the side pane splits off to one side; below, it opens zoomed. */
const WIDE_COLUMNS = 140
/** How long a left pane in Herdr Desktop waits for the ccpopout mod to move it, in ms. */
const HC_PLACE_MS = 3000
const HC_PLACE_POLL_MS = 150

type Side = 'right' | 'left'
/** The side `/popout side` opens on: the plugin's `side` setting, read at load. */
let settingSide: Side = 'right'
/** Whether the panes open in the clean view where none was chosen yet: the plugin's `clean` setting. */
let settingClean = true
/** Whether the side pane draws Claude's words in Claude Code's colors: the plugin's `claudeColors` setting. */
let settingClaudeColors = true
/** The chords `/popout keys add` binds in the Chat context, each to the action it runs. */
const KEYS: Readonly<Record<string, string>> = {
  'ctrl+x p': 'command:popout',
  'ctrl+x t': 'command:popout-side',
  'ctrl+x l': 'command:popout-left',
  'ctrl+x r': 'command:popout-right',
}
/** Chords earlier releases bound to another of ccpopout's commands: still ccpopout's, moved by `keys add`, taken out by `keys remove`. */
const OLD_KEYS: Readonly<Record<string, string>> = {
  'ctrl+x r': 'command:popout',
}
/** How far down the window the row being read is, as a share of its rows: about where the eye rests. */
const READ_SHARE = 0.35

/** The row of a window `rows` tall being read, from 0: about a third of the way down. */
function readRowOf(rows: number): number {
  return Math.max(0, Math.floor((rows - 1) * READ_SHARE))
}

/** Where each turn shown before was left, by its prompt's place among the messages: going back returns there. */
const places = new Map<number, { scroll: number; cursor: number; offset?: number }>()

/**
 * The scroll bounds of the turn last drawn, for the handlers that move
 * `scrollRows`: a cache the next draw refreshes, so a reload loses nothing.
 */
let maxScroll = 0
let windowRows = 10
/** Of the turn last drawn: each item's first and last row, and the row the window starts at. */
let itemRows: { item: number; first: number; last: number }[] = []
let drawnScroll = 0
let drawnWidth = 0
/**
 * Of the turn last drawn: true in the fullscreen layout, where the cursor's
 * item is held at the row being read and blank rows past the turn's
 * last let the last item come there too.
 */
let isCentered = false
/**
 * Held from a change to a turn's rows (a fold of many, the clean view, a new
 * width): how far down the window the cursor's item was. A draw is pure and
 * cannot move `scrollRows`, so each one places the window by this instead,
 * until a handler that moves the window or the cursor takes it up (`settle`).
 */
let anchor: { start: number; offset: number } | undefined
/**
 * Where the turn stood before `z`, and (`after`) as first drawn in the other
 * view: `z` pressed again with the turn still there returns to where it was.
 */
let cleanBack: { start: number; wasClean: boolean; scroll: number; cursor: number; after?: { scroll: number; cursor: number } } | undefined
/** Where the turn stood before `e` showed the whole message: folding it returns there. */
let expandBack: { start: number; scroll: number; cursor: number } | undefined
/** Where the turn's window stood when the help opened over it. */
let helpBack = 0
/** The cells left of the turn's rows, where the cursor's bar is drawn. */
const GUTTER = 2
/** The cell at the right edge, where the scroll bar is drawn. */
const BAR = 1
/**
 * Where the engine's own window over the pane's tree is held: one row down,
 * so it has a row to move to either way and reports every wheel tick and
 * arrow as `ui.scroll`. The pane turns those into moves of `scrollRows`.
 */
const PIN = 1
/** True while the pane itself moves the engine's window to PIN: no scroll meant. */
let isPinning = false

type Patch = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }[]

function countPatch(patch: Patch | undefined): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const hunk of patch ?? []) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) added++
      else if (line.startsWith('-')) removed++
    }
  }
  return { added, removed }
}

function lineCount(text: string | undefined): number {
  const trimmed = (text ?? '').trimEnd()
  return trimmed === '' ? 0 : trimmed.split('\n').length
}

/** The one-line summary for a result, or undefined to leave it to the engine. */
function summarize(tool: string, output: unknown): string | undefined {
  if (output === null || typeof output !== 'object') return undefined
  const out = output as Record<string, unknown>

  if (tool === 'Edit' || tool === 'Write') {
    const { added, removed } = countPatch(out.structuredPatch as Patch | undefined)
    if (tool === 'Write' && out.type === 'create') {
      return `new file · ${lineCount(out.content as string)} lines`
    }
    if (added === 0 && removed === 0) return undefined
    return `+${added} −${removed}`
  }

  if (tool === 'Bash') {
    if (out.backgroundTaskId !== undefined || out.isImage === true) return undefined
    const stdout = lineCount(out.stdout as string)
    const stderr = lineCount(out.stderr as string)
    if (stdout + stderr === 0) return undefined
    const parts = [`${stdout} lines`]
    if (stderr > 0) parts.push(`${stderr} stderr`)
    if (out.interrupted === true) parts.push('interrupted')
    return parts.join(' · ')
  }

  return undefined
}

/** Text safe for Code and Markdown: no escapes or control characters, bounded. */
function clean(text: string, max = MAX_TEXT): string {
  const plain = text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  return plain.length > max ? `${plain.slice(0, max)}\n… (${plain.length - max} more characters)` : plain
}

/**
 * A slash command sent to Claude (a skill, a custom command): its name and
 * arguments. One the engine ran itself (/clear, /model) starts with its name
 * instead, and is no message.
 */
const COMMAND = /^\s*<command-message>[\s\S]*?<\/command-message>\s*<command-name>([\s\S]*?)<\/command-name>\s*(?:<command-args>([\s\S]*)<\/command-args>)?/

/**
 * A person's prompt with the engine's tagged blocks taken out; '' for none.
 * A slash command reads as it was typed.
 */
function promptText(message: SessionMessage): string {
  if (message.role !== 'user' || (message.toolResults?.length ?? 0) > 0) return ''
  const command = COMMAND.exec(message.text)
  if (command !== null) return `${command[1]} ${command[2] ?? ''}`.trim()
  return message.text.replace(/<([a-z][a-z0-9-]*)>[\s\S]*?<\/\1>/g, '').trim()
}

function shortPath(path: unknown): string {
  if (typeof path !== 'string') return ''
  const parts = path.split('/')
  return parts.length > 2 ? parts.slice(-2).join('/') : path
}

function callLabel(use: ToolUseSummary): string {
  const input = use.input
  let arg = ''
  if (use.tool === 'Bash') arg = String(input.command ?? '').split('\n')[0] ?? ''
  else if ('file_path' in input) arg = shortPath(input.file_path)
  else if ('pattern' in input) arg = String(input.pattern)
  else if ('path' in input) arg = shortPath(input.path)
  if (arg.length > 60) arg = `${arg.slice(0, 59)}…`
  return arg === '' ? use.tool : `${use.tool}(${arg})`
}

/** One row of the pane's body: exactly one terminal row when drawn. */
type Line = {
  text: string
  color?: string
  isDim?: boolean
  isBold?: boolean
  /** A ground for the row to its edges: the header's, under the expanded message. */
  bg?: string
  /**
   * On a tool call's row: its mark and the tool's name, drawn in the tool
   * color before `text` (the argument and summary), apart from Claude's prose.
   */
  head?: string
  /** Which of the turn's items (a reply, a tool call) the row belongs to. */
  item?: number
  /** Set on a tool call's summary row that folds: pressing it toggles the call. */
  call?: { id: string; isUnfolded: boolean; kind: CallKind }
}

/** What the fold keys group a row under: a file's diff, a shell run, another call, or a reply of Claude's. */
type CallKind = 'diff' | 'bash' | 'other' | 'text'

function callKind(tool: string): CallKind {
  return tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit' || tool === 'NotebookEdit' ? 'diff' : tool === 'Bash' ? 'bash' : 'other'
}

/** The pane's keys, as its help lists them: a Button's hotkey is one lowercase letter. */
const HELP: [string, [string, string][]][] = [
  ['Messages', [
    ['p   n', 'older, newer message of yours'],
    ['e', 'show or hide the whole message'],
  ]],
  ['Items (Claude\'s replies and tool calls)', [
    ['↑   ↓', 'previous, next item'],
    ['o', 'open or fold the item'],
    ['c', 'copy the item (a call: its command or diff, and output)'],
    ['click', 'pick a call, and open or fold it'],
  ]],
  ['Scrolling', [
    ['k   j', 'one row up, down'],
    ['u   d', 'half a page up, down'],
    ['wheel', 'scrolls'],
  ]],
  ['All at once', [
    ['a', 'everything (tool calls, errors too, and replies): fold all when a call is open, else open all'],
    ['f', 'the same for the diffs (Edit, Write)'],
    ['b', 'the same for the Bash output'],
    ['r', 'the same for Claude\'s replies'],
    ['z', 'clean view: hide the tool calls, or show them again'],
  ]],
  ['Other', [
    ['h', 'this help'],
    ['q  esc', 'close (over the help: back to the turn)'],
  ]],
]

function helpLines(width: number): Line[] {
  const keys = Math.max(...HELP.flatMap(([, items]) => items.map(([key]) => key.length)))
  const lines: Line[] = []
  for (const [title, items] of HELP) {
    if (lines.length > 0) lines.push({ text: '' })
    lines.push({ text: title, isBold: true })
    for (const [key, text] of items) {
      const rows = wrapWords(text, Math.max(10, width - keys - 5))
      rows.forEach((row, at) => lines.push({ text: `  ${(at === 0 ? key : '').padEnd(keys)}   ${row}` }))
    }
  }
  return lines
}

/** Splits text into rows of at most `width` cells, breaking long lines hard. */
function wrapRows(text: string, width: number): string[] {
  const rows: string[] = []
  for (const line of text.split('\n')) {
    if (line === '') rows.push('')
    for (let at = 0; at < line.length; at += width) rows.push(line.slice(at, at + width))
  }
  return rows
}

/** Wraps one line at word boundaries, continuation rows under its indent. */
function wrapWords(line: string, width: number): string[] {
  if (line.length <= width) return [line]
  const indent = (/^(\s*(?:[-*•]\s+|\d+\.\s+)?)/.exec(line)?.[1] ?? '').replace(/\S/g, ' ').slice(0, width >> 1)
  const rows: string[] = []
  let row = ''
  for (const word of line.split(/(?<=\s)/)) {
    if (row.length + word.trimEnd().length > width && row.trim() !== '') {
      rows.push(row.trimEnd())
      row = indent
    }
    row += word
    while (row.trimEnd().length > width) {
      rows.push(row.slice(0, width))
      row = indent + row.slice(width)
    }
  }
  if (row.trim() !== '') rows.push(row.trimEnd())
  return rows
}

/** An assistant reply as rows: headings bold, code fences dim, the rest plain. */
function proseLines(markdown: string, width: number): Line[] {
  const lines: Line[] = []
  let isFenced = false
  for (const raw of clean(markdown).split('\n')) {
    if (/^\s*```/.test(raw)) {
      isFenced = !isFenced
      continue
    }
    if (isFenced) {
      for (const row of wrapRows(raw, width - 2)) lines.push({ text: `  ${row}`, color: 'cyan' })
      continue
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(raw)
    const text = (heading?.[1] ?? raw).replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')
    if (text.trim() === '') {
      if (lines.at(-1)?.text !== '') lines.push({ text: '' })
      continue
    }
    for (const row of wrapWords(text, width)) lines.push({ text: row, isBold: heading !== null })
  }
  while (lines.at(-1)?.text === '') lines.pop()
  return lines
}

/** A tool call as rows: its summary, and beneath it the result when unfolded. */
function callLines(use: ToolUseSummary, stored: boolean | undefined, width: number): Line[] {
  const label = callLabel(use)
  const rest = label.slice(use.tool.length)
  const call = (isUnfolded: boolean) => ({ id: use.tool_use_id, isUnfolded, kind: callKind(use.tool) })
  if (use.isError) {
    const isUnfolded = stored ?? true
    const rows = isUnfolded ? wrapRows(clean(use.text ?? 'failed'), width - 2) : []
    return [
      { head: `${isUnfolded ? '▾' : '▸'} ${use.tool}`, text: `${rest} · error`, color: 'red', call: call(isUnfolded) },
      ...capped(rows.map(row => ({ text: `  ${row}`, color: 'red' }))),
    ]
  }
  if (use.result === undefined && use.text === undefined) return [{ head: `• ${use.tool}`, text: `${rest} · running…`, isDim: true }]

  const out = (use.result ?? {}) as Record<string, unknown>
  let summary: string
  let body: Line[] = []
  if (use.tool === 'Edit' || use.tool === 'Write') {
    summary = summarize(use.tool, out) ?? 'no change'
    const patch = (out.structuredPatch as Patch | undefined) ?? []
    for (const hunk of patch) {
      body.push({ text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, isDim: true })
      for (const line of hunk.lines) {
        const color = line.startsWith('+') ? 'green' : line.startsWith('-') ? 'red' : undefined
        for (const row of wrapRows(clean(line), width - 2)) body.push({ text: `  ${row}`, color, isDim: color === undefined })
      }
    }
    if (patch.length === 0 && typeof out.content === 'string') {
      body = wrapRows(clean(out.content), width - 2).map(row => ({ text: `  ${row}`, color: 'green' }))
    }
  } else if (use.tool === 'Bash') {
    summary = summarize('Bash', out) ?? 'no output'
    const text = [out.stdout, out.stderr].filter(part => typeof part === 'string' && part.trim() !== '').join('\n')
    if (text !== '') body = wrapRows(clean(text).trimEnd(), width - 2).map(row => ({ text: `  ${row}`, isDim: true }))
  } else {
    const text = clean(use.text ?? '').trim()
    const count = lineCount(text)
    summary = count <= 1 ? 'done' : `${count} lines`
    if (text !== '') body = wrapRows(text, width - 2).map(row => ({ text: `  ${row}`, isDim: true }))
  }

  if (body.length === 0) return [{ head: `• ${use.tool}`, text: `${rest} · ${summary}`, isDim: true }]
  const isUnfolded = stored ?? false
  return [
    { head: `${isUnfolded ? '▾' : '▸'} ${use.tool}`, text: `${rest} · ${summary}`, call: call(isUnfolded) },
    ...(isUnfolded ? capped(body) : []),
  ]
}

/** The row the clean view draws for a run of tool calls: how many, of which tools. */
function hiddenLine(uses: ToolUseSummary[], width: number): Line {
  const counts = new Map<string, number>()
  for (const use of uses) counts.set(use.tool, (counts.get(use.tool) ?? 0) + 1)
  const tools = [...counts].map(([tool, count]) => (count === 1 ? tool : `${count} ${tool}`)).join(', ')
  const errors = uses.filter(use => use.isError).length
  const tail = errors === 0 ? '' : ` · ${errors} ${errors === 1 ? 'error' : 'errors'}`
  const text = `⋯ ${uses.length} tool ${uses.length === 1 ? 'call' : 'calls'} · ${tools}`
  const room = Math.max(8, width - tail.length)
  return { text: `${text.length > room ? `${text.slice(0, room - 1)}…` : text}${tail}`, isDim: true }
}

function capped(lines: Line[]): Line[] {
  if (lines.length <= MAX_BODY_LINES) return lines
  return [...lines.slice(0, MAX_BODY_LINES), { text: `  … ${lines.length - MAX_BODY_LINES} more lines`, isDim: true }]
}

/** `scrollRows` moved by `by` rows, kept inside the turn last drawn. */
function scrolledBy(was: number, by: number): number {
  return Math.max(0, Math.min(maxScroll, Math.min(was, maxScroll) + by))
}

/** Makes the window's place under a held anchor `scrollRows` itself, for a handler about to move it. */
async function settle($: EngineInterface): Promise<void> {
  if (anchor === undefined) return
  anchor = undefined
  const to = drawnScroll
  await update($, scrollRows, () => to)
}

/**
 * Moves the window `by` rows over the turn last drawn. In the fullscreen
 * layout the cursor comes to the item at the row being read (a little above
 * the middle), or the one nearest it (the one above, of two as near).
 * Elsewhere a cursor left out of
 * sight comes to the nearest item still in it: the top one going down, the
 * bottom one going up.
 */
async function scrollWindow($: EngineInterface, by: number): Promise<void> {
  await settle($)
  const from = Math.min(await read($, scrollRows), maxScroll)
  const to = scrolledBy(from, by)
  await update($, scrollRows, () => to)
  if (isCentered) {
    if (to === from) return
    const middle = to + readRowOf(windowRows)
    const away = (rows: { first: number; last: number }) => Math.max(rows.first - middle, middle - rows.last, 0)
    const near = itemRows.reduce<(typeof itemRows)[number] | undefined>((best, rows) => (best === undefined || away(rows) < away(best) ? rows : best), undefined)
    if (near !== undefined) await update($, cursorItem, () => near.item)
    return
  }
  const shown = itemRows.filter(rows => rows.last >= to && rows.first < to + windowRows)
  const cursor = await read($, cursorItem)
  if (shown.some(rows => rows.item === cursor)) return
  const near = by > 0 ? shown[0] : shown.at(-1)
  if (near !== undefined) await update($, cursorItem, () => near.item)
}

/**
 * `j` and `k`, and a wheel tick. In the fullscreen layout, with the window at
 * the turn's top, `j` takes the cursor to the next item while that item starts
 * no lower than the row being read, and `k` to the one before; elsewhere they
 * scroll a row. A long item is so read row by row: the next one past the row
 * being read would take the window over the rest of it.
 */
async function scrollRow($: EngineInterface, step: number): Promise<void> {
  if (isCentered && anchor === undefined && !(await read($, isHelpShown)) && Math.min(await read($, scrollRows), maxScroll) === 0) {
    const cursor = await read($, cursorItem)
    const at = itemRows.findIndex(rows => rows.item === cursor)
    const next = at === -1 ? undefined : itemRows[at + 1]
    const isShort = step > 0 ? next !== undefined && next.first <= readRowOf(windowRows) : at > 0
    if (isShort) return moveCursor($, step)
  }
  await scrollWindow($, step)
}

/** At most how often Claude's answer is drawn again as it streams, in ms. */
const STREAM_MS = 100

/**
 * Claude's answer as it streams in, before the session holds it: each text
 * block's text so far, by its index in the response, of the main loop's
 * newest step. `shown` is what the panes draw of it: as Claude Code draws a
 * streaming answer, whole lines alone, a line coming once it ends. `start`
 * is the place of the turn's prompt among the messages, `prompt` its text:
 * the side pane finds the turn by it; `newest`, the index of the newest
 * block begun, of any kind.
 */
let streaming: { start: number; prompt: string; texts: string[]; shown: string[]; newest: number; file?: string } | undefined
/** When the stream was last drawn, by `$.clock.now()`. */
let streamDrawn = 0

/** The file the side pane reads Claude's answer from as it streams. */
async function streamFile($: EngineInterface): Promise<string | undefined> {
  const config = await configDir($)
  return config === undefined ? undefined : `${config}/ccpopout-stream-${await $.session.id()}.json`
}

/**
 * The texts of `streamed` that `recorded` (the turn's replies the session
 * holds) lacks: those still only streaming.
 */
function unrecorded(streamed: readonly string[], recorded: readonly string[]): string[] {
  const held = recorded.map(text => text.trim()).join('\n')
  return streamed.filter(text => text.trim() !== '' && !held.includes(text.trim()))
}

/**
 * The whole lines of a block's text streamed so far: all of it once the
 * block is whole (`isWhole`), else up to its last line's end.
 */
function wholeLines(text: string, isWhole: boolean): string {
  return isWhole ? text : text.slice(0, text.lastIndexOf('\n') + 1)
}

/**
 * Draws in both panes the whole lines streamed so far, when there are new
 * ones: at most every STREAM_MS. `isWhole` (the response is whole) draws it
 * all, now.
 */
async function drawStream($: EngineInterface, isWhole: boolean): Promise<void> {
  if (streaming === undefined) return
  const { texts, newest } = streaming
  // A block before the newest is whole: another began after it.
  const shown = texts.map((text, index) => wholeLines(text, isWhole || index < newest))
  if (shown.join('\0') === streaming.shown.join('\0')) return
  const now = await $.clock.now()
  if (!isWhole && now - streamDrawn < STREAM_MS) return
  streamDrawn = now
  streaming.shown = shown
  await refresh($)
  if (streaming.file === undefined || (await read($, sidePane)) === null) return
  const whole = shown.filter(text => text !== undefined && text.trim() !== '')
  try {
    await $.fs.write(streaming.file, JSON.stringify({ prompt: streaming.prompt, texts: whole }))
  } catch {}
}

/** Lets go of the streamed answer: the turn is over, and the session holds what it kept of it. */
async function endStream($: EngineInterface): Promise<void> {
  const file = streaming?.file
  streaming = undefined
  if (file === undefined) return
  try {
    if (await $.fs.exists(file)) await $.fs.remove(file)
  } catch {}
}

/** Keeps the open pane current as the conversation grows. */
async function refresh($: EngineInterface): Promise<void> {
  if ((await $.ui.panes()).some(pane => pane.id === PANE)) $.ui.invalidate('ui.render')
}

const PANE_ARGS = {
  id: PANE,
  title: 'Popout',
  focus: true,
  closeOnEscape: true,
  holdToasts: true,
  rows: WANTED_ROWS,
  columns: 100,
} as const

/**
 * Takes the keyboard back for the pane after an Escape it refused to close
 * on: Escape hands the keys to the prompt either way, a moment after.
 */
async function refocus($: EngineInterface): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    await $.clock.sleep(40)
    await $.ui.open(PANE_ARGS)
    const moved = await $.ui.focus({ requestId: PANE, key: 'help' }).catch(() => ({ deny: 'failed' }))
    if (!('deny' in moved)) return
  }
}

/** The plugin's version off its manifest, read once; '' when it cannot be read. */
let version: string | undefined
async function pluginVersion($: EngineInterface): Promise<string> {
  if (version !== undefined) return version
  let read = ''
  try {
    const manifest = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`))
    if (typeof manifest.version === 'string') read = manifest.version
  } catch {}
  version = read
  return read
}

/** A reply or a call as plain text for the clipboard: prose as written, a call with its result. */
function copyText(entry: string | ToolUseSummary): string {
  if (typeof entry === 'string') return entry
  const out = (entry.result !== null && typeof entry.result === 'object' ? entry.result : {}) as Record<string, unknown>
  const input = entry.input as Record<string, unknown>
  if (entry.tool === 'Bash') {
    const streams = [out.stdout, out.stderr].filter(part => typeof part === 'string' && part.trim() !== '').join('\n')
    return `$ ${String(input.command ?? '')}\n${entry.isError || streams === '' ? (entry.text ?? '') : streams}`.trimEnd()
  }
  const patch = (out.structuredPatch as Patch | undefined) ?? []
  if (patch.length > 0) {
    const file = String(out.filePath ?? input.file_path ?? '')
    const hunks = patch.map(hunk => `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join('\n')}`)
    return `--- ${file}\n+++ ${file}\n${hunks.join('\n')}`
  }
  if (typeof out.content === 'string' && !entry.isError) return out.content
  return `${callLabel(entry)}\n${entry.text ?? ''}`.trimEnd()
}

/** Shows `text` in the pane's rule for two seconds. */
async function flash($: EngineInterface, text: string): Promise<void> {
  await update($, notice, () => text)
  await $.clock.sleep(2000)
  await update($, notice, was => (was === text ? '' : was))
}

/**
 * Moves the cursor an item up or down the turn last drawn, the window after
 * it. In the fullscreen layout the item's first row comes to the row being
 * read, about a third of the way down the window. Elsewhere the item comes whole into view, or its top where it is
 * taller.
 */
async function moveCursor($: EngineInterface, step: number): Promise<void> {
  if (itemRows.length === 0) return
  await settle($)
  // Read here, not as last drawn: a second arrow may come before the first is drawn.
  const scroll = Math.min(await read($, scrollRows), maxScroll)
  const cursor = await read($, cursorItem)
  const isShown = (rows: { first: number; last: number }) => rows.last >= scroll && rows.first < scroll + windowRows
  let at = itemRows.findIndex(rows => rows.item === cursor)
  if (at === -1 || !isShown(itemRows[at] as { first: number; last: number })) {
    // Scrolled out of sight: the cursor comes to what is on screen.
    const shown = itemRows.filter(isShown)
    const near = step > 0 ? shown[0] : shown.at(-1)
    if (near !== undefined) at = itemRows.indexOf(near)
    else at = Math.max(0, at)
  } else if (at + step < 0 || at + step >= itemRows.length) {
    // At either end the window still moves, so the first and last rows are reached.
    await update($, scrollRows, was => scrolledBy(was, step))
    return
  } else at += step
  const to = itemRows[at]
  if (to === undefined) return
  await update($, cursorItem, () => to.item)
  if (isCentered) await update($, scrollRows, () => Math.max(0, Math.min(maxScroll, to.first - readRowOf(windowRows))))
  else if (to.first < scroll) await update($, scrollRows, () => to.first)
  else if (to.last >= scroll + windowRows) await update($, scrollRows, () => Math.min(maxScroll, Math.min(to.first, to.last - windowRows + 1)))
}

/** The Claude config directory: `CLAUDE_CONFIG_DIR`, else ~/.claude; undefined where neither is known. */
async function configDir($: EngineInterface): Promise<string | undefined> {
  try {
    const home = await $.env.get('HOME')
    return (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (home === undefined ? undefined : `${home}/.claude`)
  } catch {
    return undefined
  }
}

/** A chord and the command it runs, as the messages of `/popout keys` and `keys add` name them. */
const keyLine = (chord: string, action = KEYS[chord]) => `  ${chord}  →  /${action?.replace(/^command:/, '')}`

/**
 * `/popout keys add`: puts ccpopout's chords (KEYS) into keybindings.json in the
 * config directory, in the Chat context; `/popout keys remove` takes out the
 * chords bound to ccpopout's commands. A chord bound to something else is
 * left as it is. A file that is not JSON (comments, say) is not touched.
 *
 * @returns what it did, to print
 */
async function keysCommand($: EngineInterface, isAdding: boolean): Promise<string> {
  const config = await configDir($)
  if (config === undefined) return 'ccpopout could not find the Claude config directory, so it added no keys.'
  const path = `${config}/keybindings.json`
  const byHand = `Nothing was changed. You can add the keys yourself: the README's "Key bindings" section shows how.`
  let text = ''
  try {
    text = await $.fs.read(path)
  } catch {}
  let file: { bindings?: unknown }
  try {
    file = text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    return `${path} is not plain JSON (it may have comments), so ccpopout left it alone. ${byHand}`
  }
  const blocks = file?.bindings ?? []
  if (file === null || typeof file !== 'object' || Array.isArray(file) || !Array.isArray(blocks)) {
    return `${path} does not look like a key bindings file, so ccpopout left it alone. ${byHand}`
  }
  type Block = { context?: unknown; bindings?: Record<string, unknown> }
  const chat = (blocks as Block[]).filter(
    block => block !== null && typeof block === 'object' && block.context === 'Chat' && block.bindings !== null && typeof block.bindings === 'object',
  )
  const save = () => $.fs.write(path, `${JSON.stringify({ ...file, bindings: file.bindings ?? blocks }, null, 2)}\n`)

  if (!isAdding) {
    const removed: string[] = []
    for (const block of chat) {
      for (const [chord, action] of Object.entries(KEYS)) {
        if (block.bindings?.[chord] !== action && (OLD_KEYS[chord] === undefined || block.bindings?.[chord] !== OLD_KEYS[chord])) continue
        removed.push(keyLine(chord, String(block.bindings?.[chord])))
        delete block.bindings[chord]
      }
    }
    if (removed.length === 0) return `There are no ccpopout keys in ${path}, so there was nothing to remove.`
    // A Chat block that held only ccpopout's keys goes with them.
    file.bindings = blocks.filter(block => !chat.includes(block) || Object.keys(block.bindings ?? {}).length > 0)
    await save()
    return [`Removed ccpopout's keys from ${path}:`, ...removed].join('\n')
  }

  const added: string[] = []
  const moved: string[] = []
  const kept: string[] = []
  const taken: string[] = []
  for (const [chord, action] of Object.entries(KEYS)) {
    const holder = chat.find(block => block.bindings !== undefined && chord in block.bindings)
    const bound = holder?.bindings?.[chord]
    if (bound === action) kept.push(chord)
    else if (holder !== undefined && bound !== undefined && bound === OLD_KEYS[chord]) {
      // An earlier release's key: ccpopout's own, so it takes its new command.
      holder.bindings = { ...holder.bindings, [chord]: action }
      moved.push(chord)
    } else if (bound !== undefined) taken.push(chord)
    else {
      let block = chat[0]
      if (block === undefined) {
        block = { context: 'Chat', bindings: {} }
        blocks.push(block)
        chat.push(block)
      }
      block.bindings = { ...block.bindings, [chord]: action }
      added.push(chord)
    }
  }
  if (added.length > 0 || moved.length > 0) await save()
  const lines: string[] = []
  if (added.length > 0) lines.push(`Added to ${path}:`, ...added.map(chord => keyLine(chord)))
  if (moved.length > 0) {
    lines.push(
      `Changed in ${path}, from what an earlier ccpopout bound ${moved.length === 1 ? 'it' : 'them'} to:`,
      ...moved.map(chord => keyLine(chord)),
    )
  }
  if (kept.length > 0) lines.push(added.length > 0 || moved.length > 0 ? 'Already there:' : `ccpopout's keys are already in ${path}:`, ...kept.map(chord => keyLine(chord)))
  if (taken.length > 0) {
    lines.push(
      `Left alone, because you use ${taken.length === 1 ? 'this key' : 'these keys'} for something else:`,
      ...taken.map(chord => `  ${chord}`),
    )
  }
  if (added.length > 0 || moved.length > 0) lines.push('Take them out again with /popout keys remove.')
  return lines.join('\n')
}

/** The views last chosen, kept for every session in a file the side pane shares: `{ isClean?, isThinkingHidden? }`. */
async function readViews($: EngineInterface): Promise<Record<string, unknown>> {
  const config = await configDir($)
  if (config === undefined) return {}
  try {
    const state = JSON.parse(await $.fs.read(`${config}/ccpopout-state.json`))
    return state !== null && typeof state === 'object' ? state : {}
  } catch {
    return {}
  }
}

async function writeViews($: EngineInterface, patch: Record<string, unknown>): Promise<void> {
  const config = await configDir($)
  if (config === undefined) return
  try {
    await $.fs.write(`${config}/ccpopout-state.json`, `${JSON.stringify({ ...(await readViews($)), ...patch })}\n`)
  } catch {}
}

/** The file the side pane reads what the session has not written yet from. */
async function liveFile($: EngineInterface): Promise<string | undefined> {
  const config = await configDir($)
  return config === undefined ? undefined : `${config}/ccpopout-live-${await $.session.id()}.json`
}

/**
 * While a dialog waits for the person the session writes nothing to its
 * transcript: the side pane is handed the newest turn as the session holds
 * it, from its prompt, to show what its transcript still lacks. Twice over:
 * as the session's messages, and in the Messages API's form, which keeps
 * Claude's thinking and each block in its order.
 */
async function writeLive($: EngineInterface): Promise<void> {
  const file = await liveFile($)
  if (file === undefined) return
  const session = await $.session.messages()
  const from = session.findLastIndex(message => promptText(message) !== '')
  if (from === -1) return
  let api: unknown[] | undefined
  try {
    const messages = await $.session.messages({ as: 'api' })
    const at = messages.findLastIndex(message => {
      if (message.role !== 'user' || message.content.some(block => block.type === 'tool_result')) return false
      const text = message.content.flatMap(block => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n')
      return promptText({ role: 'user', text, toolUses: [] }) !== ''
    })
    if (at !== -1) api = messages.slice(at)
  } catch {}
  try {
    await $.fs.write(file, JSON.stringify({ session: session.slice(from), api }))
  } catch {}
}

/** Lets go of what was kept of a turn's place: another turn is shown. */
function forgetPlace(): void {
  anchor = undefined
  cleanBack = undefined
  expandBack = undefined
  helpBack = 0
}

/** Opens the pane inside Claude Code, at its newest turn. */
async function openInnerPane($: EngineInterface): Promise<void> {
  forgetPlace()
  places.clear()
  // The view last chosen, in any session; the setting's where none was.
  const views = await readViews($)
  await update($, isClean, () => (typeof views.isClean === 'boolean' ? views.isClean : settingClean))
  await update($, turnIndex, () => 0)
  await update($, isPromptExpanded, () => false)
  await update($, scrollRows, () => 0)
  await update($, cursorItem, () => 0)
  await update($, isHelpShown, () => false)
  const opened = await $.ui.open(PANE_ARGS)
  if (!opened.isPlaced) $.ui.toast(`popout: ${opened.reason}`)
  // The pane's elements are drawn a moment after it opens; until then the
  // scroll has nothing to land on and is refused.
  isPinning = true
  for (let attempt = 0; attempt < 20; attempt++) {
    const moved = await $.ui.scroll({ in: PANE, to: { key: 'close' }, block: 'start' }).catch(() => ({ deny: 'failed' }))
    if (!('deny' in moved)) break
    await $.clock.sleep(50)
  }
  isPinning = false
}

/** A command's output when it ran and exited 0; undefined otherwise. */
async function stdoutOf($: EngineInterface, argv: readonly string[]): Promise<string | undefined> {
  try {
    const ran = await $.process.run(argv, { timeoutMs: 10000 })
    return ran.exitCode === 0 ? ran.stdout : undefined
  } catch {
    return undefined
  }
}

/** One argument quoted for the shell `herdr pane run` types into. */
function quoted(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`
}

async function herdrBin($: EngineInterface): Promise<string> {
  return (await $.env.get('HERDR_BIN_PATH')) ?? 'herdr'
}

async function hcBin($: EngineInterface): Promise<string> {
  return (await $.env.get('HC_BIN_PATH')) ?? 'hc'
}

/** A herdr-core terminal as `hc get --json` shows it; undefined where it is not known. */
async function hcTerminal($: EngineInterface, id: string): Promise<{ state?: string; labels?: Record<string, string> } | undefined> {
  try {
    return JSON.parse((await stdoutOf($, [await hcBin($), 'get', id, '--json'])) ?? '')
  } catch {
    return undefined
  }
}

async function isSidePaneAlive($: EngineInterface, pane: SidePane): Promise<boolean> {
  if (pane.mux === 'hc') return (await hcTerminal($, pane.id))?.state === 'live'
  if (pane.mux === 'herdr') return (await stdoutOf($, [await herdrBin($), 'pane', 'get', pane.id])) !== undefined
  const panes = await stdoutOf($, ['tmux', 'list-panes', '-a', '-F', '#{pane_id}'])
  return panes?.split('\n').includes(pane.id) ?? false
}

/** Closes the side pane this session opened; false when there was none. */
async function closeSidePane($: EngineInterface): Promise<boolean> {
  const pane = await read($, sidePane)
  if (pane === null) return false
  await update($, sidePane, () => null)
  if (!(await isSidePaneAlive($, pane))) return false
  const argv =
    pane.mux === 'hc'
      ? [await hcBin($), 'kill', pane.id]
      : pane.mux === 'herdr'
        ? [await herdrBin($), 'pane', 'close', pane.id]
        : ['tmux', 'kill-pane', '-t', pane.id]
  return (await stdoutOf($, argv)) !== undefined
}

/** A side asked for by name, else `CCPOPOUT_SIDE`, else the plugin's setting. */
async function sideOf($: EngineInterface, asked: Side | undefined): Promise<Side> {
  if (asked !== undefined) return asked
  const env = (await $.env.get('CCPOPOUT_SIDE'))?.trim().toLowerCase()
  return env === 'left' || env === 'right' ? env : settingSide
}

/**
 * Opens the popout program in a pane of the terminal multiplexer this session
 * runs in: beside Claude Code, on `side`, where there is room, zoomed over it
 * otherwise.
 *
 * In Herdr Desktop (herdr-core, `hc`) the pane is a terminal started with the
 * space and tab labels of this one: Desktop places it on the right, half the
 * width, and leaves the focus here. Its size and zoom are not ours to set. The
 * ccpopout mod in Desktop (`herdr-app/ccpopout`) does the rest: on the left it
 * swaps it with this pane and labels it `ccpopout.placed=left`, and it focuses
 * the pane each time its `ccpopout.focus` label changes.
 *
 * @returns '' once it is open (or was, and now has focus), 'none' where there
 *          is no multiplexer, else what went wrong
 */
async function openSidePane($: EngineInterface, side: Side): Promise<string> {
  const open = await read($, sidePane)
  if (open !== null && (await isSidePaneAlive($, open))) {
    // In Herdr Desktop the ccpopout mod gives the focus, when this label changes.
    if (open.mux === 'hc') {
      await stdoutOf($, [await hcBin($), 'label', open.id, `ccpopout.focus=${await $.clock.now()}`])
      return ''
    }
    if (open.mux === 'tmux') await stdoutOf($, ['tmux', 'select-pane', '-t', open.id])
    else await stdoutOf($, [await herdrBin($), 'pane', 'focus', '--direction', open.direction, '--pane', open.from])
    return ''
  }

  const isHerdr = (await $.env.get('HERDR_ENV')) === '1'
  const isTmux = ((await $.env.get('TMUX')) ?? '') !== ''
  const hcFrom = isHerdr || isTmux ? undefined : await $.env.get('HC_TERMINAL_ID')
  if (!isHerdr && !isTmux && (hcFrom ?? '') === '') return 'none'

  // Herdr Desktop: a pane beside this one needs its space and tab. It is not
  // zoomed where the terminal is narrow: Desktop sets its size, half the width.
  let hcPlace: { space: string; tab: string } | undefined
  if (hcFrom !== undefined && hcFrom !== '') {
    const here = await hcTerminal($, hcFrom)
    const space = here?.labels?.['herdr.space']
    const tab = here?.labels?.['herdr.tab']
    if (typeof space !== 'string' || typeof tab !== 'string') return 'none'
    hcPlace = { space, tab }
  }

  const node = (await stdoutOf($, ['node', '-p', 'process.execPath']))?.trim()
  if (node === undefined || node === '') return 'node was not found on PATH'
  const cwd = await $.session.cwd()
  const session = await $.session.id()
  const program = [node, `${$.plugin.root}/${TUI}`, '--session', session, '--cwd', cwd]
  // The view it starts in where none was chosen yet; it reads the one last chosen itself.
  program.push(settingClean ? '--clean' : '--full')
  program.push(settingClaudeColors ? '--claude-colors' : '--own-colors')
  // The pane may not have this session's environment: its transcript is found
  // under the config directory named here, not one the pane guesses.
  const config = await configDir($)
  if (config !== undefined) program.push('--config', config)
  // hc and herdr start the program without the user's shell profile, where TZ is often set.
  const tz = await $.env.get('TZ')
  if (tz !== undefined && tz !== '') program.push('--tz', tz)
  const live = await liveFile($)
  if (live !== undefined) program.push('--live', live)
  // Claude's answer as it streams, before the transcript holds it.
  const stream = await streamFile($)
  if (stream !== undefined) program.push('--stream', stream)
  // A session just resumed holds its history in memory, its file empty until
  // the next message: the program starts from this snapshot, and removes it.
  try {
    if (config !== undefined) {
      const snapshot = `${config}/ccpopout-snapshot-${session}.json`
      await $.fs.write(snapshot, JSON.stringify(await $.session.messages()))
      program.push('--snapshot', snapshot)
    }
  } catch {}

  if (hcPlace !== undefined && hcFrom !== undefined) {
    const hc = await hcBin($)
    // Desktop opens it on the right; on the left, the ccpopout mod there swaps
    // it with the pane of the terminal named here.
    const left = side === 'left' ? ['--label', 'ccpopout.side=left', '--label', `ccpopout.from=${hcFrom}`] : []
    // Desktop leaves the focus here: the mod moves it to the new pane, as herdr's --focus does.
    const focus = ['--label', `ccpopout.focus=${await $.clock.now()}`]
    // hc runs from a narrow PATH: the program is named by its full path, as node is.
    // --no-notify: no notes about the pane typed into this terminal.
    const started = await stdoutOf($, [
      hc, 'run', '--bg', '--no-notify', '--json', '--cwd', cwd,
      '--label', `herdr.space=${hcPlace.space}`, '--label', `herdr.tab=${hcPlace.tab}`, ...left, ...focus,
      '--', ...program,
    ])
    let id: unknown
    try {
      id = JSON.parse(started ?? '{}').address
    } catch {}
    if (typeof id !== 'string' || id === '') return 'hc could not start the program'
    let isLeft = false
    for (let waited = 0; side === 'left' && waited < HC_PLACE_MS; waited += HC_PLACE_POLL_MS) {
      await $.clock.sleep(HC_PLACE_POLL_MS)
      isLeft = (await hcTerminal($, id))?.labels?.['ccpopout.placed'] === 'left'
      if (isLeft) break
    }
    if (side === 'left' && !isLeft) {
      $.ui.toast('popout: Herdr Desktop opened it on the right; its ccpopout mod moves it left (see the README)')
    }
    const pane: SidePane = { mux: 'hc', id, from: hcFrom, direction: isLeft ? 'left' : 'right' }
    await update($, sidePane, () => pane)
    return ''
  }

  if (isHerdr) {
    const herdr = await herdrBin($)
    const from = await $.env.get('HERDR_PANE_ID')
    if (from === undefined) return 'HERDR_PANE_ID is not set'
    let columns = 0
    try {
      const layout = JSON.parse((await stdoutOf($, [herdr, 'pane', 'layout', '--pane', from])) ?? '{}')
      const panes: { pane_id: string; rect: { width: number } }[] = layout.result?.layout?.panes ?? []
      columns = panes.find(pane => pane.pane_id === from)?.rect.width ?? 0
    } catch {}
    const direction = columns >= WIDE_COLUMNS ? side : 'down'

    // herdr splits only right or down: a left pane is a right one swapped
    // over, the new pane the source so that it keeps the focus.
    const split = await stdoutOf($, [
      herdr, 'pane', 'split', from, '--direction', direction === 'left' ? 'right' : direction, '--ratio', '0.5', '--cwd', cwd, '--focus',
    ])
    let id: unknown
    try {
      id = JSON.parse(split ?? '{}').result?.pane?.pane_id
    } catch {}
    if (typeof id !== 'string') return 'herdr could not split the pane'
    // `exec`: the pane's shell becomes the program, so the pane closes with it.
    const started = await stdoutOf($, [herdr, 'pane', 'run', id, ` exec ${program.map(quoted).join(' ')}`])
    if (started === undefined) {
      await stdoutOf($, [herdr, 'pane', 'close', id])
      return 'herdr could not start the program'
    }
    if (direction === 'left') await stdoutOf($, [herdr, 'pane', 'swap', '--source-pane', id, '--target-pane', from])
    if (direction === 'down') await stdoutOf($, [herdr, 'pane', 'zoom', id, '--on'])
    const pane: SidePane = { mux: 'herdr', id, from, direction }
    await update($, sidePane, () => pane)
    return ''
  }

  const from = (await $.env.get('TMUX_PANE')) ?? ''
  const target = from === '' ? [] : ['-t', from]
  const columns = Number((await stdoutOf($, ['tmux', 'display-message', '-p', ...target, '#{pane_width}']))?.trim() ?? 0)
  const direction = columns >= WIDE_COLUMNS ? side : 'down'
  const placed = { right: ['-h'], left: ['-h', '-b'], down: ['-v'] }[direction]
  const split = await stdoutOf($, ['tmux', 'split-window', ...placed, '-P', '-F', '#{pane_id}', '-c', cwd, ...target, ...program])
  const id = split?.trim() ?? ''
  if (id === '') return 'tmux could not split the pane'
  if (direction === 'down') await stdoutOf($, ['tmux', 'resize-pane', '-Z', '-t', id])
  const pane: SidePane = { mux: 'tmux', id, from, direction }
  await update($, sidePane, () => pane)
  return ''
}

/** `/popout side`: the side pane, or the pane inside where no multiplexer is. */
async function showSidePane($: EngineInterface, asked?: Side): Promise<void> {
  const failure = await openSidePane($, await sideOf($, asked))
  if (failure === '') return
  $.ui.toast(failure === 'none' ? 'popout: no herdr, tmux or Herdr Desktop pane here, opened inside instead' : `popout: ${failure}, opened inside instead`)
  await openInnerPane($)
}

export const register: Register = (on, options) => {
  if (options.side === 'left' || options.side === 'right') settingSide = options.side
  if (typeof options.clean === 'boolean') settingClean = options.clean
  settingClaudeColors = options.claudeColors !== false

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'popout',
      description: 'Read the session: what Claude did since each of your messages',
      argumentHint: '[side|left|right|close|keys add|keys remove]',
      immediate: true,
    })
    // `/popout side`, `left` and `right` under names of their own: a key binds
    // to a command, not to its arguments.
    await $.command.register({
      name: 'popout-side',
      description: 'Read the session in a herdr, tmux or Herdr Desktop pane beside Claude Code',
      immediate: true,
    })
    await $.command.register({
      name: 'popout-left',
      description: 'Read the session in a herdr, tmux or Herdr Desktop pane left of Claude Code',
      immediate: true,
    })
    await $.command.register({
      name: 'popout-right',
      description: 'Read the session in a herdr, tmux or Herdr Desktop pane right of Claude Code',
      immediate: true,
    })
    return next(e)
  })

  on('command.run', { command: 'popout' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase().replace(/\s+/g, ' ')
    if (arg === 'side') await showSidePane($)
    else if (arg === 'left' || arg === 'right') await showSidePane($, arg)
    else if (arg === 'close') {
      if (!(await closeSidePane($))) $.ui.toast('popout: no side pane is open')
    } else if (arg === 'keys add' || arg === 'keys remove') return { text: await keysCommand($, arg === 'keys add') }
    else if (arg === 'keys') {
      return {
        text: [
          'ccpopout can give itself these keys:',
          ...Object.keys(KEYS).map(chord => keyLine(chord)),
          '/popout keys add puts them in your keybindings.json; /popout keys remove takes them out.',
        ].join('\n'),
      }
    } else if (arg !== '') return { text: `Usage: /popout [side|left|right|close|keys add|keys remove] (got "${e.args.trim()}")` }
    else await openInnerPane($)
    return {}
  })

  on('command.run', { command: 'popout-side' }, async $ => {
    await showSidePane($)
    return {}
  })
  on('command.run', { command: 'popout-left' }, async $ => {
    await showSidePane($, 'left')
    return {}
  })
  on('command.run', { command: 'popout-right' }, async $ => {
    await showSidePane($, 'right')
    return {}
  })

  // The side pane follows this session alone: as the session ends (an exit,
  // a /clear, a resume, a signal, the plugin turned off) the pane closes,
  // and the files handed to it go, rather than stay open on a session
  // that will not write again.
  on('session.end', async ($, e, next) => {
    await closeSidePane($)
    const config = await configDir($)
    if (config !== undefined) {
      for (const file of [`${config}/ccpopout-live-${e.sessionId}.json`, `${config}/ccpopout-stream-${e.sessionId}.json`]) {
        try {
          if (await $.fs.exists(file)) await $.fs.remove(file)
        } catch {}
      }
    }
    return next(e)
  })

  // Escape (or the close mark) over the help returns to the turn; the next closes.
  on('ui.close', async ($, e, next) => {
    if (e.id !== PANE || e.origin.kind !== 'person' || !(await read($, isHelpShown))) return next(e)
    await update($, isHelpShown, () => false)
    await update($, scrollRows, () => helpBack)
    void refocus($)
    return { value: undefined }
  })

  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    // An arrow (a row, from the keys: no pointer) moves the cursor over the
    // turn's items; the wheel and the page keys move the window.
    const isArrow = e.origin.kind === 'person' && e.pointer === undefined && Math.abs(e.by) === 1
    if (isPinning) return next({ ...e, offset: PIN })
    if (isArrow && !(await read($, isHelpShown))) await moveCursor($, e.by)
    // A wheel tick at rest is a row, as `j` and `k`: at the turn's top the cursor goes item by item first.
    else if (e.pointer !== undefined && Math.abs(e.by) === 1) await scrollRow($, e.by)
    else await scrollWindow($, e.by)
    return next({ ...e, offset: PIN })
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined) await endStream($)
    await refresh($)
    return done
  })

  // Claude's answer shows in the panes as it streams, not only once the
  // session holds it: each text piece is kept, and both panes drawn anew
  // as each line of it ends.
  on('turn.step', async function* ($, e, next) {
    const isShown = e.agentId === undefined && ((await read($, sidePane)) !== null || (await $.ui.panes()).some(pane => pane.id === PANE))
    if (!isShown) return yield* next(e)
    const messages = await $.session.messages()
    const start = messages.findLastIndex(message => promptText(message) !== '')
    if (start === -1) return yield* next(e)
    const texts: string[] = []
    streaming = { start, prompt: promptText(messages[start] as SessionMessage), texts, shown: [], newest: -1, file: await streamFile($) }
    const stream = next(e)
    for await (const chunk of stream) {
      yield chunk
      if (streaming?.texts !== texts || !('index' in chunk)) continue
      streaming.newest = Math.max(streaming.newest, chunk.index)
      if (chunk.kind === 'text') texts[chunk.index] = (texts[chunk.index] ?? '') + chunk.text
      await drawStream($, false)
    }
    await drawStream($, true)
    return await stream.result
  })

  // A call shows in the pane as it starts (one waiting on the person may wait long), and again when answered.
  on('tool.call', async ($, e, next) => {
    await refresh($)
    const ran = await next(e)
    await refresh($)
    return ran
  })

  // A dialog put to the person (a question, a permission): until it is
  // answered the session writes nothing of its turn to the transcript, so the
  // side pane is handed it. This fires only where the person is asked, not
  // for an ask the mode settles (auto's classifier); the hook decides nothing.
  on('classic.PermissionRequest', async ($, e, next) => {
    if (e.agent_id === undefined && (await read($, sidePane)) !== null) await writeLive($)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const width = Math.max(20, e.props.bodyColumns)
    // An inline pane is only as tall as its tree, up to the layout's cap, so the
    // tree asks for a whole screen and draws into the rows it was granted. The
    // rest is blank and never shown: the drawing starts PIN rows down, where
    // `ui.scroll` holds the engine's window.
    const screenRows = Math.max(HEADER_ROWS + 3, e.props.scroll.bodyRows)
    const treeRows = Math.max(screenRows + 2 * PIN, e.viewport?.rows ?? 0)
    const messages = await $.session.messages()

    const prompts: number[] = []
    messages.forEach((message, at) => {
      if (promptText(message) !== '') prompts.push(at)
    })
    if (prompts.length === 0) {
      // The header's row all the same, so `q` closes this as it does a turn.
      return (
        <Box flexDirection="column" width={width} height={treeRows}>
          <Box height={PIN} flexShrink={0} />
          <Box flexDirection="row" width={width} height={1} flexShrink={0} overflow="hidden" backgroundColor={HEADER_BG}>
            <Button key="close" hotkey="q" plain onPress={() => $.ui.close({ id: PANE })}>
              close
            </Button>
            <Box flexGrow={1} backgroundColor={HEADER_BG} />
          </Box>
          <Text dimColor>No messages yet.</Text>
        </Box>
      )
    }

    const index = Math.min(await read($, turnIndex), prompts.length - 1)
    const start = prompts[prompts.length - 1 - index] ?? 0
    const end = prompts[prompts.length - index] ?? messages.length
    const prompt = clean(promptText(messages[start] as SessionMessage))
    const isExpanded = await read($, isPromptExpanded)

    // The body, one entry per terminal row, so the window over it is exact.
    // Two cells on the left are the cursor's: the bar beside the item it is on.
    const inner = width - GUTTER - BAR
    const lines: Line[] = []
    /** The turn's items in order: a reply's text, or a tool call. */
    const items: (string | ToolUseSummary)[] = []
    if (isExpanded) {
      // The whole message on the header's ground, set apart from the turn.
      lines.push({ text: '', bg: HEADER_BG })
      for (const row of prompt.split('\n').flatMap(line => wrapWords(line, inner - 2))) lines.push({ text: ` ${row}`, isBold: true, bg: HEADER_BG })
      lines.push({ text: '', bg: HEADER_BG })
      lines.push({ text: '' })
    }
    // The clean view leaves Claude's words alone: each run of tool calls
    // between them is one row saying how many there were.
    const isCleanView = await read($, isClean)
    let hidden: ToolUseSummary[] = []
    const flush = () => {
      if (hidden.length > 0) lines.push(hiddenLine(hidden, inner))
      hidden = []
    }
    const turn = messages.slice(start + 1, end)
    // Of the newest turn, what Claude is still writing: after what the session holds.
    if (streaming?.start === start && end === messages.length) {
      const recorded = turn.flatMap(message => (message.role === 'assistant' ? [message.text] : []))
      for (const text of unrecorded(streaming.shown.filter(text => text !== undefined), recorded)) turn.push({ role: 'assistant', text, toolUses: [] })
    }
    for (const message of turn) {
      if (message.role !== 'assistant') continue
      if (message.text.trim() !== '') {
        flush()
        if (lines.length > 0 && lines.at(-1)?.text !== '') lines.push({ text: '' })
        const item = items.push(message.text) - 1
        // Claude's own words: a bullet on the first row, the rest under it.
        // A reply of several rows folds to its first, as a call does.
        const prose = proseLines(message.text, inner - 2)
        const id = `text:${start}:${item}`
        const isUnfolded = (await read($, { ...turnOpen, id })) ?? true
        // Folded, its first rows of text stay (two where there is height), the
        // last saying how much there is.
        const foldedRows = e.props.placement === 'dock' && screenRows >= ROOMY_ROWS ? 2 : 1
        const fold = prose.length > foldedRows ? { id, isUnfolded, kind: 'text' as const } : undefined
        if (fold !== undefined && !isUnfolded) {
          const kept = prose.filter(line => line.text !== '').slice(0, foldedRows)
          const tail = ` · ${prose.length} lines`
          const room = Math.max(8, inner - 2 - tail.length)
          kept.forEach((line, at) => {
            const isLast = at === kept.length - 1
            const text = isLast ? `${line.text.length > room ? `${line.text.slice(0, room - 1)}…` : line.text}${tail}` : line.text
            if (at === 0) lines.push({ head: '▸ ', text, item, call: fold })
            else lines.push({ ...line, text: `  ${text}`, item })
          })
        } else {
          prose.forEach((line, at) => {
            lines.push({ ...line, item, call: at === 0 ? fold : undefined, text: line.text === '' ? '' : `${at === 0 ? '●' : ' '} ${line.text}` })
          })
        }
        lines.push({ text: '' })
      }
      for (const use of message.toolUses) {
        const item = items.push(use) - 1
        if (isCleanView) {
          hidden.push(use)
          continue
        }
        for (const line of callLines(use, await read($, { ...turnOpen, id: use.tool_use_id }), inner)) lines.push({ ...line, item })
      }
    }
    flush()
    while (lines.at(-1)?.text === '') lines.pop()
    if (lines.length === 0) lines.push({ text: 'Claude has not answered this message yet.', isDim: true })

    const calls = lines.flatMap(line => (line.call === undefined ? [] : [line.call]))
    const cursor = Math.min(await read($, cursorItem), Math.max(0, items.length - 1))
    const cursorCall = lines.find(line => line.item === cursor && line.call !== undefined)?.call
    // A new width wraps the rows anew: the cursor's item stays on its row of the screen.
    if (drawnWidth !== 0 && width !== drawnWidth && anchor === undefined) {
      const was = itemRows.find(rows => rows.item === cursor)
      if (was !== undefined) anchor = { start, offset: was.first - drawnScroll }
    }
    drawnWidth = width
    itemRows = []
    lines.forEach((line, at) => {
      if (line.item === undefined) return
      const rows = itemRows.at(-1)
      if (rows?.item === line.item) rows.last = at
      else itemRows.push({ item: line.item, first: at, last: at })
    })
    const cursorRows = itemRows.find(rows => rows.item === cursor)
    const isHelp = await read($, isHelpShown)
    if (isHelp) {
      lines.splice(0, lines.length, ...helpLines(inner))
      itemRows = []
    }

    // Which message, and how it starts: a row, or a few where there is height.
    const position = `${prompts.length - index}/${prompts.length} › `
    const titleAll = `${position}${prompt}`.split('\n').filter(line => line.trim() !== '').flatMap(line => wrapWords(line, width))
    const titleMost = !isExpanded && e.props.placement === 'dock' && screenRows >= ROOMY_ROWS ? TITLE_ROWS : 1
    let titles = titleAll.slice(0, titleMost)
    if (titleAll.length > titleMost && !isExpanded) {
      const last = titles[titleMost - 1] ?? ''
      titles[titleMost - 1] = `${last.length > width - 2 ? last.slice(0, width - 2) : last} …`
    }
    if (isHelp) titles = [`${`ccpopout ${await pluginVersion($)}`.trimEnd()} · Keys · h, q or esc returns`]

    windowRows = screenRows - (HEADER_ROWS - 1 + titles.length)
    isCentered = e.props.placement === 'dock'
    // Blank rows past the turn's last: the last item comes to the row being read too.
    const tailRows = isCentered && !isHelp ? windowRows - 1 - readRowOf(windowRows) : 0
    maxScroll = Math.max(0, lines.length + tailRows - windowRows)
    let scrolled = Math.min(await read($, scrollRows), maxScroll)
    if (!isHelp && anchor?.start === start && cursorRows !== undefined) {
      scrolled = Math.max(0, Math.min(maxScroll, cursorRows.first - anchor.offset))
      // An item the change took out of the window is brought back: whole when it fits, else its top.
      if (cursorRows.last < scrolled || cursorRows.first >= scrolled + windowRows) {
        scrolled = Math.max(0, Math.min(maxScroll, Math.min(cursorRows.first, cursorRows.last - windowRows + 1)))
      }
    }
    if (!isHelp) drawnScroll = scrolled
    if (cleanBack !== undefined && cleanBack.after === undefined && cleanBack.start === start && cleanBack.wasClean !== isCleanView) {
      cleanBack.after = { scroll: scrolled, cursor }
    }
    const shown = lines.slice(scrolled, scrolled + windowRows)

    /**
     * Runs a change to the turn's rows, the cursor's item kept on the row of
     * the screen it is on; false where there is no item to keep (the help, an
     * empty turn).
     */
    const keepPlace = async (change: () => Promise<void>): Promise<boolean> => {
      await settle($)
      if (!isHelp && cursorRows !== undefined) anchor = { start, offset: cursorRows.first - scrolled }
      await change()
      return anchor !== undefined
    }
    // Another turn is shown where it was left, when it was shown before: the
    // cursor's item on the row of the screen it was on. Else from its top.
    const go = (to: number) => async () => {
      const index = Math.max(0, Math.min(prompts.length - 1, to))
      const toStart = prompts[prompts.length - 1 - index] ?? 0
      if (!isHelp && !isExpanded && toStart !== start) {
        places.set(start, { scroll: scrolled, cursor, offset: cursorRows === undefined ? undefined : cursorRows.first - scrolled })
      }
      forgetPlace()
      const place = toStart === start ? undefined : places.get(toStart)
      if (place?.offset !== undefined) anchor = { start: toStart, offset: place.offset }
      await update($, turnIndex, () => index)
      await update($, isPromptExpanded, () => false)
      await update($, scrollRows, () => place?.scroll ?? 0)
      await update($, cursorItem, () => place?.cursor ?? 0)
      await update($, isHelpShown, () => false)
    }
    const scroll = (by: number) => () => scrollWindow($, by)
    const rowKey = (step: number) => () => scrollRow($, step)
    // One lowercase key each, so a key toggles: fold while any is open, else open.
    const foldAll = (kind?: CallKind) => async () => {
      const group = calls.filter(call => kind === undefined || call.kind === kind)
      // `a` goes by the tool calls where there are any: a reply starts open,
      // and would have the first press fold where it is meant to open.
      const tools = kind === undefined ? group.filter(call => call.kind !== 'text') : []
      const isUnfolded = !(tools.length > 0 ? tools : group).some(call => call.isUnfolded)
      await keepPlace(async () => {
        for (const call of group) await update($, { ...turnOpen, id: call.id }, () => isUnfolded)
      })
    }
    const hasKind = (kind: CallKind) => calls.some(call => call.kind === kind)
    // Over a prompt box holding text the pane opens without the keyboard,
    // which only the person can then hand it.
    const flashed = await read($, notice)
    const hint = flashed !== '' ? `── ${flashed} ` : e.props.isFocused ? '' : '── ctrl+x tab: keys here '
    // How many rows there are above and below the window, or that it is at an end.
    const below = lines.length - scrolled - shown.length
    // A turn the window holds whole shows neither: the blank rows past its end are all there is to scroll to.
    const isWhole = lines.length <= windowRows
    const range = isWhole ? '' : ` ${scrolled === 0 ? 'top' : `↑ ${scrolled}`} · ${below <= 0 ? 'end' : `↓ ${below}`} `
    // Which of the items the turn shows (hidden ones not counted) the cursor is on, of how many.
    const cursorAt = itemRows.findIndex(rows => rows.item === cursor)
    const blocks = isHelp || itemRows.length === 0 ? '' : ` ▌ ${cursorAt === -1 ? '·' : cursorAt + 1}/${itemRows.length} `
    // The scroll bar: the window's share of the rows, at its place among them.
    const thumb = Math.max(1, Math.round((windowRows * windowRows) / Math.max(1, lines.length + tailRows)))
    const thumbAt = maxScroll === 0 ? 0 : Math.round((scrolled / maxScroll) * (windowRows - thumb))
    const bar = (at: number) => (
      <Box width={BAR} flexShrink={0}>
        <Text color={at >= thumbAt && at < thumbAt + thumb ? 'cyan' : undefined} dimColor={at < thumbAt || at >= thumbAt + thumb}>
          {isWhole ? ' ' : at >= thumbAt && at < thumbAt + thumb ? '┃' : '│'}
        </Text>
      </Box>
    )

    return (
      <Box flexDirection="column" width={width} height={treeRows}>
        <Box height={PIN} flexShrink={0} />
        <Box flexDirection="row" width={width} height={1} flexShrink={0} overflow="hidden" backgroundColor={HEADER_BG}>
          <Button key="older" hotkey="p" plain dimColor={index >= prompts.length - 1} onPress={go(index + 1)}>
            ◂
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="newer" hotkey="n" plain dimColor={index === 0} onPress={go(index - 1)}>
            ▸
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="expand" hotkey="e" plain onPress={async () => {
            // The whole message is read from its top; folded again, the turn is where it was.
            await settle($)
            const back = isExpanded && expandBack?.start === start ? expandBack : undefined
            expandBack = isExpanded || isHelp ? undefined : { start, scroll: scrolled, cursor }
            await update($, isPromptExpanded, was => !was)
            if (back !== undefined) await update($, cursorItem, () => back.cursor)
            await update($, scrollRows, () => back?.scroll ?? 0)
          }}>
            {isExpanded ? 'collapse' : 'expand'}
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="help" hotkey="h" plain onPress={async () => {
            // The help opens at its top, over the turn; closed, the turn is where it was.
            await settle($)
            if (!isHelp) helpBack = scrolled
            await update($, isHelpShown, was => !was)
            await update($, scrollRows, () => (isHelp ? helpBack : 0))
          }}>
            help
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="close" hotkey="q" plain onPress={async () => {
            if (!isHelp) return $.ui.close({ id: PANE })
            await update($, isHelpShown, () => false)
            await update($, scrollRows, () => helpBack)
          }}>
            close
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="toggleItem" hotkey="o" plain dimColor={cursorCall === undefined} onPress={async () => {
            await settle($)
            if (cursorCall !== undefined) await update($, { ...turnOpen, id: cursorCall.id }, () => !cursorCall.isUnfolded)
          }}>
            {cursorCall?.isUnfolded === true ? 'fold' : 'open'}
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="copy" hotkey="c" plain dimColor={items.length === 0} onPress={async () => {
            const entry = items[cursor]
            if (entry === undefined || isHelp) return
            const text = copyText(entry)
            const copied = await $.ui.copy({ text, surface: e.surface })
            const count = text.split('\n').length
            void flash($, copied.isCopied ? `copied · ${count} ${count === 1 ? 'line' : 'lines'}` : 'could not copy')
          }}>
            copy
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="clean" hotkey="z" plain onPress={async () => {
            const back = cleanBack
            cleanBack = undefined
            if (back !== undefined && back.start === start && back.after?.scroll === scrolled && back.after.cursor === cursor) {
              // Nothing moved since: the turn is back where it was.
              anchor = undefined
              await update($, isClean, was => !was)
              await writeViews($, { isClean: !isCleanView })
              await update($, cursorItem, () => back.cursor)
              await update($, scrollRows, () => back.scroll)
              return
            }
            cleanBack = { start, wasClean: isCleanView, scroll: scrolled, cursor }
            const isKept = await keepPlace(async () => {
              // A cursor on a call now hidden comes to the reply after it, or the last.
              const replies = items.flatMap((entry, at) => (typeof entry === 'string' ? [at] : []))
              if (!isCleanView && typeof items[cursor] !== 'string') {
                await update($, cursorItem, () => replies.find(at => at > cursor) ?? replies.at(-1) ?? 0)
              }
              await update($, isClean, was => !was)
            })
            // Kept for the next pane, and every session's.
            await writeViews($, { isClean: !isCleanView })
            if (!isKept) cleanBack = undefined
          }}>
            {isCleanView ? 'full' : 'clean'}
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="foldAll" hotkey="a" plain dimColor={calls.length === 0} onPress={foldAll()}>
            all
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="foldDiffs" hotkey="f" plain dimColor={!hasKind('diff')} onPress={foldAll('diff')}>
            diff
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="foldBash" hotkey="b" plain dimColor={!hasKind('bash')} onPress={foldAll('bash')}>
            bash
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="foldReplies" hotkey="r" plain dimColor={!hasKind('text')} onPress={foldAll('text')}>
            text
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="up" hotkey="k" plain dimColor={scrolled === 0} onPress={rowKey(-1)}>
            ▲
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="down" hotkey="j" plain dimColor={scrolled >= maxScroll} onPress={rowKey(1)}>
            ▼
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="pageUp" hotkey="u" plain dimColor={scrolled === 0} onPress={scroll(-Math.max(1, windowRows >> 1))}>
            pg▲
          </Button>
          <Box width={2} flexShrink={0} backgroundColor={HEADER_BG} />
          <Button key="pageDown" hotkey="d" plain dimColor={scrolled >= maxScroll} onPress={scroll(Math.max(1, windowRows >> 1))}>
            pg▼
          </Button>
          <Box flexGrow={1} backgroundColor={HEADER_BG} />
        </Box>
        {titles.map(title => (
          <Box width={width} height={1} flexShrink={0} overflow="hidden" backgroundColor={HEADER_BG}>
            <Text bold backgroundColor={HEADER_BG} wrap="truncate-end">
              {title.length > width ? `${title.slice(0, width - 1)}…` : title.padEnd(width)}
            </Text>
          </Box>
        ))}
        <Box width={width} height={1} flexShrink={0} overflow="hidden">
          <Text dimColor wrap="truncate-end">
            {hint}
            {'─'.repeat(Math.max(0, width - hint.length - blocks.length - range.length - 2))}
            {blocks}
            {range}
            {'──'}
          </Text>
        </Box>
        {shown.map((line, at) => {
          const head = line.head ?? ''
          const room = Math.max(1, inner - head.length)
          const text = line.text.length > room ? `${line.text.slice(0, room - 1)}…` : line.text
          const gutter = (
            <Text color="cyan" wrap="truncate-end">
              {!isHelp && line.item === cursor ? '▌ ' : '  '}
            </Text>
          )
          if (line.head === undefined) {
            return (
              <Box flexDirection="row" width={width} height={1} flexShrink={0} overflow="hidden">
                <Box width={GUTTER} flexShrink={0} backgroundColor={line.bg}>
                  {gutter}
                </Box>
                <Box width={inner} flexShrink={0} overflow="hidden" backgroundColor={line.bg}>
                  <Text color={line.color} dimColor={line.isDim} bold={line.isBold} backgroundColor={line.bg} wrap="truncate-end">
                    {line.text === '' ? ' ' : line.text}
                  </Text>
                </Box>
                {bar(at)}
              </Box>
            )
          }
          // A Button takes no color: the mark and name are a Text before it,
          // and the press target is the rest of the row.
          return (
            <Box flexDirection="row" width={width} height={1} flexShrink={0} overflow="hidden">
              {gutter}
              <Text color={line.call?.kind === 'text' ? undefined : (line.color ?? TOOL_COLOR)} bold={line.call?.kind === 'text' || line.call?.isUnfolded === true} wrap="truncate-end">
                {head}
              </Text>
              {line.call === undefined ? (
                <Text dimColor wrap="truncate-end">
                  {text}
                </Text>
              ) : (
                <Button
                  key={`call:${line.call.id}`}
                  label={text}
                  plain
                  dimColor={!line.call.isUnfolded && line.call.kind !== 'text'}
                  onPress={((call, item) => async () => {
                    await settle($)
                    if (item !== undefined) await update($, cursorItem, () => item)
                    await update($, { ...turnOpen, id: call.id }, () => !call.isUnfolded)
                  })(line.call, line.item)}
                />
              )}
              <Box flexGrow={1} />
              {bar(at)}
            </Box>
          )
        })}
      </Box>
    )
  })
}
