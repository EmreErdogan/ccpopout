#!/usr/bin/env node
// ccpopout as a terminal program of its own, for a multiplexer's side pane:
// what Claude did since each of the person's messages, read live from the
// session's transcript file.
//
//   node popout.mjs <transcript.jsonl>
//   node popout.mjs --session <id> [--cwd <dir>] [--config <dir>] [--snapshot <messages.json>] [--live <messages.json>] [--stream <texts.json>] [--clean|--full] [--claude-colors|--own-colors] [--tz <zone>]
//
// A session just resumed has its history in memory only, its file filled at
// the next message: until then the view shows the snapshot its opener wrote.
// While a dialog waits for the person (a question, a permission) the session
// writes nothing to its file: the opener's live file holds what it has not
// written yet, at the end of the newest turn.
// The session writes Claude's answer to its file once it is whole: as it
// streams, the opener's stream file holds the text so far.
//
// The clean view and the hidden thinking are kept between runs, in a file of
// ccpopout's own in the Claude config directory; `--clean` and `--full` say
// which view a first run starts in (clean when neither is given).
//
// No dependencies: plain ANSI on the alternate screen.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const POLL_MS = 200
/** How often the theme (and, for `auto`, the terminal's ground) is asked again. */
const THEME_MS = 3000
const MAX_TEXT = 200000
/** Most rows one unfolded tool result shows; the rest is counted, not drawn. */
const MAX_BODY_LINES = 2000
/** Most rows of the message the header shows; `e` shows it whole. */
const TITLE_ROWS = 2
/** Below this many terminal rows the header keeps to one row of the message. */
const ROOMY_ROWS = 16
/** A terminal sends a few wheel events to a notch: a row each makes about three to the notch. */
const WHEEL_ROWS = 1
/** How far down the window the row being read is, as a share of its rows: about where the eye rests. */
const READ_SHARE = 0.35
/** Two presses of the button this close in time, in one cell, are a double click. */
const DOUBLE_CLICK_MS = 400
/** The rows of a folded reply that stay in view. */
const FOLDED_ROWS = 2
/** The cells left of the turn's rows, where the cursor's bar is drawn. */
const GUTTER = 2
/** The cell at the right edge, where the scroll bar is drawn. */
const BAR = 1

// ───────────────────────────── styles ─────────────────────────────

const ESC = '\x1b'
const RESET = `${ESC}[0m`
const S = {
  bold: '1',
  dim: '2',
  italic: '3',
  underline: '4',
  strike: '9',
  inverse: '7',
  red: '31',
  green: '32',
  yellow: '33',
  blue: '34',
  magenta: '35',
  cyan: '36',
  gray: '90',
  tool: '94',
  /** A gray of its own, for what is read but stands back (a time, where the window is): the theme's (`gray`) is too faint. */
  stamp: '38;5;245',
  /** Claude's thinking: near the plain text, set apart by its italics more than its color. */
  thought: '38;5;251',
  headerBg: '48;5;237',
  hoverBg: '48;5;240',
  addBg: '48;5;22',
  delBg: '48;5;52',
}
const sgr = (...codes) => codes.filter(Boolean).join(';')

// ───────────────────────────── syntax ─────────────────────────────

const rgb = hex => `38;2;${hex.match(/../g).map(pair => parseInt(pair, 16)).join(';')}`

/**
 * The colors of code in a fenced block, as Claude Code draws it: Monokai
 * Extended on a dark theme, GitHub on a light one, the terminal's own colors
 * on an ANSI theme.
 */
const PALETTES = {
  dark: {
    plain: rgb('f8f8f2'),
    comment: rgb('75715e'),
    string: rgb('e6db74'),
    number: rgb('be84ff'),
    keyword: rgb('f92672'),
    type: sgr(S.italic, rgb('66d9ef')),
    fn: rgb('a6e22e'),
    builtin: rgb('66d9ef'),
    variable: rgb('fd971f'),
    tag: rgb('f92672'),
    attr: rgb('a6e22e'),
    add: S.green,
    del: S.red,
    hunk: S.cyan,
    bg: '48;5;235',
  },
  light: {
    plain: rgb('323232'),
    comment: rgb('969896'),
    string: rgb('183691'),
    number: rgb('0086b3'),
    keyword: rgb('a71d5d'),
    type: rgb('0086b3'),
    fn: rgb('795da3'),
    builtin: rgb('0086b3'),
    variable: rgb('ed6a43'),
    tag: rgb('63a35c'),
    attr: rgb('795da3'),
    add: rgb('55a532'),
    del: rgb('bd2c00'),
    hunk: rgb('795da3'),
    bg: '48;2;246;248;250',
  },
  ansi: {
    plain: '',
    comment: S.gray,
    string: S.green,
    number: S.magenta,
    keyword: S.red,
    type: S.cyan,
    fn: S.yellow,
    builtin: S.cyan,
    variable: S.yellow,
    tag: S.red,
    attr: S.yellow,
    add: S.green,
    del: S.red,
    hunk: S.cyan,
    bg: '',
  },
}

/** The palette code is drawn in: the session's theme, and for `auto`, the terminal's ground. */
const theme = { setting: 'dark', ground: undefined }
function palette() {
  const name = theme.setting === 'auto' ? (theme.ground ?? 'dark') : theme.setting
  if (name.endsWith('-ansi')) return PALETTES.ansi
  return name.startsWith('light') ? PALETTES.light : PALETTES.dark
}

/** Claude Code's theme, from the config directory's settings (or its older home, .claude.json). */
function readTheme() {
  const dir = configDir()
  const files = [path.join(dir, 'settings.json'), process.env.CLAUDE_CONFIG_DIR ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json')]
  for (const file of files) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8')).theme
      if (typeof value === 'string' && value !== '') return value
    } catch {}
  }
  return 'dark'
}

/**
 * How Claude's words are drawn. `claude`: as Claude Code draws them (inline
 * code in its theme's permission color, links bright blue, the first heading
 * bold, italic and underlined, the others bold, a list's mark a dash). `ours`:
 * ccpopout's own (inline code cyan, the first two headings magenta).
 */
const prose = { isClaude: false }

/** Claude Code's color for inline code, by theme. */
const INLINE_CODE = {
  dark: rgb('b1b9f9'),
  light: rgb('5769f7'),
  'dark-daltonized': rgb('99ccff'),
  'light-daltonized': rgb('3366ff'),
  'dark-ansi': '94',
  'light-ansi': S.blue,
}

/** The styles of the parts of a reply, in the colors asked for. */
function proseStyles() {
  if (!prose.isClaude) {
    return { code: S.cyan, link: sgr(S.underline, S.blue), heading: depth => (depth <= 2 ? sgr(S.bold, S.magenta) : S.bold), quoteBar: S.gray, bullet: '•', mark: S.gray }
  }
  const name = theme.setting === 'auto' ? (theme.ground ?? 'dark') : theme.setting
  return {
    code: INLINE_CODE[name] ?? INLINE_CODE[name.startsWith('light') ? 'light' : 'dark'],
    link: '94',
    heading: depth => (depth === 1 ? sgr(S.bold, S.italic, S.underline) : S.bold),
    quoteBar: S.dim,
    bullet: '-',
    mark: '',
  }
}

const words = text => new Set(text.split(/\s+/).filter(Boolean))

/** Languages by the way they comment and the words they keep. */
const C_KEYWORDS = words(`
  abstract as async await break case catch class const continue debugger default defer delete do else enum export
  extends final finally for from func function go goto if impl implements import in instanceof interface let loop
  match mod move mut namespace new of override package private protected pub public readonly return select static
  struct super switch throw throws trait try type typeof unsafe use var void where while with yield fn chan map
  range declare keyof satisfies get set is virtual using operator template typename sizeof extern inline`)
const PY_KEYWORDS = words(`
  and as assert async await break class continue def del elif else except finally for from global if import in is
  lambda nonlocal not or pass raise return try while with yield match case`)
const SH_KEYWORDS = words(`
  if then else elif fi for while until do done case esac function in select return export local readonly declare
  set unset shift source alias exit break continue eval exec trap`)
const SH_BUILTINS = words(`
  echo printf cd ls cat grep sed awk find xargs rm cp mv mkdir touch chmod chown git npm npx node pnpm yarn bun
  python python3 pip curl wget make docker kubectl test read sudo tar head tail sort uniq wc tee env which`)
const RB_KEYWORDS = words(`
  alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo
  rescue retry return self super then true undef unless until when while yield require attr_reader attr_accessor`)
const SQL_KEYWORDS = words(`
  select from where and or not insert into values update set delete create table index view drop alter add column
  primary key foreign references join left right inner outer on group by order having limit offset as distinct union
  all case when then else end is null like in exists between begin commit rollback returning with default unique`)
const LUA_KEYWORDS = words(`and break do else elseif end for function goto if in local not or repeat return then until while`)
const CONSTANTS = words(`true false null undefined nil None True False NaN Infinity self this iota`)
const BUILTINS = words(`
  console window document process require module exports Math JSON Object Array String Number Boolean Promise Map Set
  Error Symbol BigInt Date RegExp print len range str int float list dict tuple set bool open isinstance super fmt
  println printf Vec Box Option Result Some Ok Err std`)

const LANGUAGES = {}
const define = (names, spec) => {
  for (const name of names.split(' ')) LANGUAGES[name] = spec
}
define('js javascript jsx mjs cjs ts typescript tsx java c h cpp c++ cc hpp cs csharp go golang rust rs swift kotlin kt scala dart php groovy', {
  line: '//',
  block: ['/*', '*/'],
  strings: '"\'`',
  keywords: C_KEYWORDS,
})
define('py python python3', { line: '#', triple: true, strings: '"\'', keywords: PY_KEYWORDS, decorators: true })
define('sh bash zsh shell console fish ksh', { line: '#', strings: '"\'', keywords: SH_KEYWORDS, builtins: SH_BUILTINS, vars: true })
define('rb ruby', { line: '#', strings: '"\'', keywords: RB_KEYWORDS, symbols: true })
define('yaml yml toml ini conf dockerfile makefile make r perl pl nix', { line: '#', strings: '"\'', keys: true, keywords: words('FROM RUN CMD COPY ADD ENV WORKDIR EXPOSE ENTRYPOINT ARG USER VOLUME LABEL') })
define('json jsonc json5', { line: '//', block: ['/*', '*/'], strings: '"', keys: true, keywords: new Set() })
define('sql psql mysql sqlite postgres postgresql', { line: '--', block: ['/*', '*/'], strings: '\'"', keywords: SQL_KEYWORDS, isCaseless: true })
define('lua', { line: '--', strings: '"\'', keywords: LUA_KEYWORDS })
define('hs haskell elm', { line: '--', block: ['{-', '-}'], strings: '"', keywords: words('case class data deriving do else if import in infix instance let module newtype of then type where') })
define('css scss sass less', { block: ['/*', '*/'], line: '//', strings: '"\'', isCss: true, keywords: new Set() })
define('html xml svg vue svelte xhtml', { isMarkup: true })

const escapeRe = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A language's tokens as one pattern: each alternative a group, tried in order at each place. */
function lexer(spec) {
  const parts = []
  const kinds = []
  const add = (kind, source) => {
    parts.push(`(${source})`)
    kinds.push(kind)
  }
  if (spec.isMarkup) {
    add('comment', '<!--[\\s\\S]*?(?:-->|$)')
    add('tag', '</?[A-Za-z][\\w:.-]*|/?>')
    add('string', '"[^"]*"|\'[^\']*\'')
    add('attr', '\\b[A-Za-z_:][\\w:.-]*(?==)')
    add('number', '&[#\\w]+;')
  } else {
    if (spec.block) add('comment', `${escapeRe(spec.block[0])}[\\s\\S]*?(?:${escapeRe(spec.block[1])}|$)`)
    if (spec.line) add('comment', `${escapeRe(spec.line)}[^\\n]*`)
    if (spec.triple) add('string', '"""[\\s\\S]*?(?:"""|$)|\'\'\'[\\s\\S]*?(?:\'\'\'|$)')
    for (const quote of spec.strings ?? '') {
      const q = escapeRe(quote)
      add('string', quote === '`' ? '`(?:\\\\[\\s\\S]|[^\\\\`])*`?' : `${q}(?:\\\\.|[^\\\\${q}\\n])*${q}?`)
    }
    if (spec.vars) add('variable', '\\$\\{[^}\\n]*\\}?|\\$[\\w@#?*!$-]')
    if (spec.decorators) add('fn', '@[\\w.]+')
    if (spec.symbols) add('number', ':[A-Za-z_]\\w*[?!]?')
    if (spec.isCss) {
      add('number', '#[0-9a-fA-F]{3,8}\\b')
      add('builtin', '[\\w-]+(?=\\s*:[^:])')
      add('fn', '[.#][\\w-]+|@[\\w-]+')
    }
    add('number', '\\b(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)[a-zA-Z]*\\b')
    add('word', '[A-Za-z_][\\w$]*[!?]?')
  }
  return { pattern: new RegExp(parts.join('|'), 'g'), kinds }
}

const lexers = new Map()

/** The lines of a fenced block, each as styled segments; a language not known, as plain text. */
function highlight(lines, lang) {
  const colors = palette()
  if (lang === 'diff' || lang === 'patch') {
    return lines.map(line => [{ t: line, s: line.startsWith('+') ? colors.add : line.startsWith('-') ? colors.del : line.startsWith('@@') ? colors.hunk : colors.plain }])
  }
  const spec = LANGUAGES[lang]
  if (spec === undefined) return lines.map(line => [{ t: line, s: colors.plain }])
  if (!lexers.has(lang)) lexers.set(lang, lexer(spec))
  const { pattern, kinds } = lexers.get(lang)
  const source = lines.join('\n')
  const segs = []
  const push = (t, kind) => {
    if (t !== '') segs.push({ t, s: colors[kind] ?? colors.plain })
  }
  let last = 0
  let previous = ''
  pattern.lastIndex = 0
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    if (match[0] === '') {
      pattern.lastIndex++
      continue
    }
    push(source.slice(last, match.index), 'plain')
    last = match.index + match[0].length
    let kind = kinds[match.slice(1).findIndex(group => group !== undefined)]
    const text = match[0]
    if (kind === 'word') {
      const after = source.slice(last).match(/^\s*(.)/)?.[1]
      const word = spec.isCaseless ? text.toLowerCase() : text
      if (spec.keywords.has(word)) kind = 'keyword'
      else if (CONSTANTS.has(text)) kind = 'number'
      else if (/^(?:class|struct|interface|enum|trait|type|impl|extends|implements|new)$/.test(previous)) kind = 'type'
      else if (/^(?:function|def|fn|func)$/.test(previous)) kind = 'fn'
      else if (spec.builtins?.has(text) || BUILTINS.has(text)) kind = 'builtin'
      else if (after === '(') kind = 'fn'
      else if (/^[A-Z][a-z0-9]\w*$/.test(text) && !spec.isCaseless) kind = 'type'
      else if (spec.keys && after === ':') kind = 'attr'
      else kind = 'plain'
      previous = text
    } else if (kind === 'string' && spec.keys && /^\s*:/.test(source.slice(last))) {
      kind = 'attr'
    }
    push(text, kind)
  }
  push(source.slice(last), 'plain')

  // Back into lines: a segment that spans a line break (a block comment, a long string) is cut there.
  const out = [[]]
  for (const seg of segs) {
    seg.t.split('\n').forEach((part, at) => {
      if (at > 0) out.push([])
      if (part !== '') out.at(-1).push({ t: part, s: seg.s })
    })
  }
  return out
}

// ───────────────────────────── text width ─────────────────────────────

const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}​-‏︀-️]$/u
const WIDE =
  /^[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]$/u

function charWidth(ch) {
  if (ch < '\x7f') return 1
  if (ZERO_WIDTH.test(ch)) return 0
  return WIDE.test(ch) ? 2 : 1
}

function textWidth(text) {
  let width = 0
  for (const ch of text) width += charWidth(ch)
  return width
}

/**
 * The characters of `text` in the cells from `from` up to `to`, as runs of
 * neighbours with the cell each starts in; those in `skips` (cell ranges) left out.
 */
function cellRuns(text, from, to, skips = []) {
  const runs = []
  let col = 0
  let run
  for (const ch of text) {
    if (col >= to) break
    const w = charWidth(ch)
    if (col >= from && !skips.some(([first, end]) => col >= first && col < end)) {
      if (run === undefined) runs.push((run = { start: col, text: '' }))
      run.text += ch
    } else if (w > 0) run = undefined
    col += w
  }
  return runs
}

/** A drawn row as the text on screen: no escapes, and not the scroll bar at its edge. */
function plainOf(line) {
  return line.split(/\x1b\[\d+G/)[0].replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
}

/** `text` cut to at most `width` cells, with an ellipsis when it was longer. */
function truncate(text, width) {
  if (textWidth(text) <= width) return text
  let out = ''
  let used = 0
  for (const ch of text) {
    const w = charWidth(ch)
    if (used + w > width - 1) break
    out += ch
    used += w
  }
  return `${out}…`
}

/** Text safe to draw: no escapes or control characters, tabs spread, bounded. */
function clean(text, max = MAX_TEXT) {
  const plain = String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')
  return plain.length > max ? `${plain.slice(0, max)}\n… (${plain.length - max} more characters)` : plain
}

// ───────────────────────────── rows ─────────────────────────────
// A row is { segs: [{ t, s }], bg?, call? }: exactly one terminal row when
// drawn. `s` is an SGR parameter string, `bg` fills the row to the edge and
// `call` marks a tool call's summary row (pressing it toggles the call).

const row = (t = '', s = '', extra) => ({ segs: t === '' ? [] : [{ t, s }], ...extra })

/**
 * Wraps styled segments into rows of at most `width` cells at word
 * boundaries (hard where `isHard` or a word is too long), continuation rows
 * under `hang`.
 *
 * A segment marked `skip` is the layout's, not the text's: a selection leaves
 * it out, as it does `hang`. A continuation row holds as `glue` what the wrap
 * took from between it and the row before: a space, or nothing.
 */
function wrapSegs(segs, width, { first = [], hang = [], isHard = false } = {}) {
  hang = hang.map(seg => ({ ...seg, skip: true }))
  const firstWidth = first.reduce((sum, seg) => sum + textWidth(seg.t), 0)
  const hangWidth = hang.reduce((sum, seg) => sum + textWidth(seg.t), 0)
  const cells = []
  for (const seg of segs) for (const ch of seg.t) cells.push({ ch, w: charWidth(ch), s: seg.s })

  const rows = []
  let at = 0
  let isFirst = true
  let glue
  while (at < cells.length || isFirst) {
    const room = Math.max(4, width - (isFirst ? firstWidth : hangWidth))
    let used = 0
    let end = at
    let lastSpace = -1
    while (end < cells.length && used + cells[end].w <= room) {
      if (cells[end].ch === ' ') lastSpace = end
      used += cells[end].w
      end++
    }
    let next = end
    if (end < cells.length && !isHard) {
      if (cells[end].ch === ' ') next = end + 1
      else if (lastSpace > at) {
        end = lastSpace
        next = lastSpace + 1
      }
    }
    if (end === at && at < cells.length) next = end = at + 1
    const out = [...(isFirst ? first : hang)]
    for (let i = at; i < end; i++) {
      const last = out.at(-1)
      if (last !== undefined && last.s === cells[i].s && last !== first.at(-1) && last !== hang.at(-1)) last.t += cells[i].ch
      else out.push({ t: cells[i].ch, s: cells[i].s })
    }
    rows.push(glue === undefined ? { segs: out } : { segs: out, glue })
    glue = next > end ? ' ' : ''
    at = next
    isFirst = false
  }
  return rows
}

// ───────────────────────────── markdown ─────────────────────────────

/** Inline markdown as styled segments over the `base` style. */
function inline(text, base = '') {
  const segs = []
  const styles = proseStyles()
  const pattern =
    /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|~~([^~\n]+?)~~|(?<![\w*])\*([^*\s][^*\n]*?)\*(?![\w*])|(?<![\w_])_([^_\s][^_\n]*?)_(?![\w_])|\[([^\]\n]+)\]\(([^)\s]+)\)/g
  let last = 0
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) segs.push({ t: text.slice(last, match.index), s: base })
    if (match[2] !== undefined) segs.push({ t: match[2], s: sgr(base, styles.code) })
    else if (match[3] !== undefined || match[4] !== undefined) segs.push(...inline(match[3] ?? match[4], sgr(base, S.bold)))
    else if (match[5] !== undefined) segs.push(...inline(match[5], sgr(base, S.strike)))
    else if (match[6] !== undefined || match[7] !== undefined) segs.push(...inline(match[6] ?? match[7], sgr(base, S.italic)))
    else if (match[8] !== undefined) segs.push(...inline(match[8], sgr(base, styles.link)))
    last = match.index + match[0].length
  }
  if (last < text.length) segs.push({ t: text.slice(last), s: base })
  return segs
}

/** Styled segments cut to at most `width` cells, an ellipsis where they were longer. */
function cutSegs(segs, width) {
  if (segs.reduce((sum, seg) => sum + textWidth(seg.t), 0) <= width) return segs
  const out = []
  let room = width - 1
  for (const seg of segs) {
    if (room <= 0) break
    let text = ''
    for (const ch of seg.t) {
      const w = charWidth(ch)
      if (w > room) break
      text += ch
      room -= w
    }
    out.push({ ...seg, t: text })
    if (text !== seg.t) break
  }
  return [...out, { t: '…', s: '' }]
}

const segsWidth = segs => segs.reduce((sum, seg) => sum + textWidth(seg.t), 0)

/** When a transcript record was written, as the clock on the wall here read; '' for none. */
function stampText(time) {
  if (typeof time !== 'number' || Number.isNaN(time)) return ''
  const at = new Date(time)
  return [at.getHours(), at.getMinutes(), at.getSeconds()].map(part => String(part).padStart(2, '0')).join(':')
}

/** Midnight, here, of the day a record was written on; undefined for no time. */
function dayOf(time) {
  if (typeof time !== 'number' || Number.isNaN(time)) return undefined
  const at = new Date(time)
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()
}

/** How many midnights lie between two records; 0 where either has no time. */
function daysBetween(from, to) {
  const first = dayOf(from)
  const last = dayOf(to)
  return first === undefined || last === undefined ? 0 : Math.round((last - first) / 86400000)
}

/** The day a record was written on, as this machine writes dates: '8 Oct', the year too when it is not this one. */
function dayText(time) {
  const at = new Date(time)
  const year = at.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }
  return at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...year })
}

/** A rule across the turn naming the day that begins under it. */
function dayRow(time, width) {
  const lead = `── ${dayText(time)} `
  return { time, segs: [{ t: `${lead}${'─'.repeat(Math.max(0, width - textWidth(lead)))}`, s: S.gray, skip: true }] }
}

/** The cells a stamp takes at a row's right edge, the gap before it counted. */
const stampRoom = stamp => (stamp === '' ? 0 : stamp.length + 2)

/** `segs` with `stamp` at the right edge of a row `width` cells wide; undefined where it does not fit. */
function stamped(segs, stamp, width) {
  const gap = width - segsWidth(segs) - stamp.length
  if (gap < 2) return undefined
  return [...segs, { t: ' '.repeat(gap), s: '', skip: true }, { t: stamp, s: S.stamp, skip: true }]
}

const splitCells = line =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map(cell => cell.trim().replace(/\\\|/g, '|'))

/** A markdown table as boxed rows, a rule between each two, its columns shrunk to fit `width`. */
function tableRows(lines, width) {
  const header = splitCells(lines[0])
  const aligns = splitCells(lines[1]).map(cell => (/^:-+:$/.test(cell) ? 'center' : /-:$/.test(cell) ? 'right' : 'left'))
  const body = lines.slice(2).map(splitCells)
  const count = Math.max(header.length, ...body.map(cells => cells.length))
  const all = [header, ...body].map((cells, at) =>
    Array.from({ length: count }, (_, col) => inline(cells[col] ?? '', at === 0 ? S.bold : '')),
  )

  const widths = Array.from({ length: count }, (_, col) => Math.max(3, ...all.map(cells => segsWidth(cells[col]))))
  const room = Math.max(count * 4, width - (3 * count + 1))
  while (widths.reduce((a, b) => a + b, 0) > room) {
    const widest = widths.indexOf(Math.max(...widths))
    if (widths[widest] <= 4) break
    widths[widest]--
  }

  const rule = (left, mid, right) => row(left + widths.map(w => '─'.repeat(w + 2)).join(mid) + right, S.gray)
  const out = [rule('┌', '┬', '┐')]
  all.forEach((cells, at) => {
    const wrapped = cells.map((segs, col) => wrapSegs(segs, widths[col]))
    const height = Math.max(...wrapped.map(rows => rows.length))
    for (let line = 0; line < height; line++) {
      const segs = [{ t: '│', s: S.gray }]
      wrapped.forEach((rows, col) => {
        const cell = rows[line]?.segs ?? []
        const pad = widths[col] - segsWidth(cell)
        const left = aligns[col] === 'right' ? pad : aligns[col] === 'center' ? pad >> 1 : 0
        segs.push({ t: ' '.repeat(left + 1), s: '' }, ...cell, { t: ' '.repeat(pad - left + 1), s: '' }, { t: '│', s: S.gray })
      })
      out.push({ segs })
    }
    if (at < all.length - 1) out.push(rule('├', '┼', '┤'))
  })
  out.push(rule('└', '┴', '┘'))
  return out
}

/** An assistant reply as rows. */
function proseRows(markdown, width) {
  const rows = []
  const source = clean(markdown).split('\n')
  const blank = () => {
    if (rows.length > 0 && rows.at(-1).segs.length > 0) rows.push(row())
  }

  for (let at = 0; at < source.length; at++) {
    const raw = source[at]

    const fence = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(raw)
    if (fence !== null) {
      const lang = fence[3].toLowerCase()
      const body = []
      for (at++; at < source.length && !source[at].trimStart().startsWith(fence[2]); at++) body.push(source[at])
      if (lang !== '') rows.push({ segs: [{ t: `  ${lang}`, s: S.gray, skip: true }] })
      const bg = palette().bg
      for (const segs of highlight(body, lang)) {
        const gutter = [{ t: '  ', s: '', skip: true }]
        for (const out of wrapSegs(segs.length > 0 ? segs : [{ t: '', s: '' }], width - 1, { first: gutter, hang: gutter, isHard: true })) {
          rows.push({ ...out, bg })
        }
      }
      continue
    }

    if (raw.trim() === '') {
      blank()
      continue
    }

    if (/^\s*\|.*\|\s*$/.test(raw) && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(source[at + 1] ?? '')) {
      const lines = [raw, source[at + 1]]
      for (at += 2; at < source.length && /^\s*\|.*\|\s*$/.test(source[at]); at++) lines.push(source[at])
      at--
      rows.push(...tableRows(lines, width))
      continue
    }

    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(raw)
    if (heading !== null) {
      blank()
      rows.push(...wrapSegs(inline(heading[2], proseStyles().heading(heading[1].length)), width))
      continue
    }

    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(raw)) {
      rows.push(row('─'.repeat(width), S.gray))
      continue
    }

    const quote = /^\s*>\s?(.*)$/.exec(raw)
    if (quote !== null) {
      const bar = [{ t: '▎ ', s: proseStyles().quoteBar, skip: true }]
      rows.push(...wrapSegs(inline(quote[1], S.italic), width, { first: bar, hang: bar }))
      continue
    }

    const item = /^(\s*)([-*+•]|\d+[.)])\s+(\[[ xX]\]\s+)?(.*)$/.exec(raw)
    if (item !== null) {
      const indent = ' '.repeat(Math.min(textWidth(item[1]), width >> 2))
      const styles = proseStyles()
      const mark = /\d/.test(item[2]) ? item[2] : styles.bullet
      const box = item[3] === undefined ? '' : /x/i.test(item[3]) ? '☑ ' : '☐ '
      const first = [{ t: `${indent}${mark} ${box}`, s: styles.mark }]
      const hang = [{ t: ' '.repeat(textWidth(first[0].t)), s: '' }]
      rows.push(...wrapSegs(inline(item[4]), width, { first, hang }))
      continue
    }

    const lead = /^\s*/.exec(raw)[0]
    const indent = lead === '' ? [] : [{ t: ' '.repeat(Math.min(textWidth(lead), width >> 2)), s: '' }]
    rows.push(...wrapSegs(inline(raw.trim()), width, { first: indent, hang: indent }))
  }
  while (rows.length > 0 && rows.at(-1).segs.length === 0) rows.pop()
  return rows
}

// ───────────────────────────── tool calls ─────────────────────────────

function countPatch(patch) {
  let added = 0
  let removed = 0
  for (const hunk of patch ?? []) {
    for (const line of hunk.lines ?? []) {
      if (line.startsWith('+')) added++
      else if (line.startsWith('-')) removed++
    }
  }
  return { added, removed }
}

function lineCount(text) {
  const trimmed = String(text ?? '').trimEnd()
  return trimmed === '' ? 0 : trimmed.split('\n').length
}

function shortPath(value) {
  if (typeof value !== 'string') return ''
  const parts = value.split('/')
  return parts.length > 2 ? parts.slice(-2).join('/') : value
}

function callLabel(call) {
  const input = call.input ?? {}
  let arg = ''
  if (call.tool === 'Bash') arg = String(input.command ?? '').split('\n')[0] ?? ''
  else if ('file_path' in input) arg = shortPath(input.file_path)
  else if ('pattern' in input) arg = String(input.pattern)
  else if ('path' in input) arg = shortPath(input.path)
  else if ('description' in input) arg = String(input.description)
  else if ('skill' in input) arg = String(input.skill)
  else if ('query' in input) arg = String(input.query)
  else if ('url' in input) arg = String(input.url)
  arg = clean(arg)
  return arg === '' ? call.tool : `${call.tool}(${arg})`
}

/** The label cut so that `tail`, the call's summary, still fits the row. */
const fitLabel = (label, tail, width) => truncate(label, Math.max(8, width - textWidth(tail) - 5))

function capped(rows) {
  if (rows.length <= MAX_BODY_LINES) return rows
  return [...rows.slice(0, MAX_BODY_LINES), row(`  … ${rows.length - MAX_BODY_LINES} more lines`, S.dim)]
}

const plainRows = (text, width, style) =>
  clean(text)
    .trimEnd()
    .split('\n')
    .flatMap(line => wrapSegs([{ t: line, s: style }], width, { first: [{ t: '  ', s: '', skip: true }], hang: [{ t: '  ', s: '' }], isHard: true }))

/** A structured patch as rows: line numbers, a sign column, tinted rows. */
function diffRows(patch, width) {
  const rows = []
  const last = Math.max(1, ...patch.map(hunk => Math.max(hunk.oldStart + hunk.oldLines, hunk.newStart + hunk.newLines)))
  const digits = String(last).length
  for (const hunk of patch) {
    rows.push({ segs: [{ t: '  ', s: '', skip: true }, { t: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, s: S.cyan }] })
    let oldAt = hunk.oldStart
    let newAt = hunk.newStart
    for (const line of hunk.lines ?? []) {
      const sign = line[0]
      if (sign === '\\') continue
      const number = sign === '-' ? oldAt++ : sign === '+' ? newAt++ : (oldAt++, newAt++)
      const tint = sign === '+' ? S.addBg : sign === '-' ? S.delBg : undefined
      const signStyle = sign === '+' ? sgr(S.green, S.bold) : sign === '-' ? sgr(S.red, S.bold) : S.gray
      const first = [
        { t: `  ${String(number).padStart(digits)} `, s: S.gray, skip: true },
        { t: `${sign === ' ' ? ' ' : sign} `, s: signStyle },
      ]
      const hang = [{ t: ' '.repeat(digits + 5), s: '' }]
      const text = clean(line.slice(1))
      for (const out of wrapSegs([{ t: text, s: tint === undefined ? S.dim : '' }], width, { first, hang, isHard: true })) {
        rows.push({ ...out, bg: tint })
      }
    }
  }
  return rows
}

/** The one-line summary and the body rows of an answered call. */
function callResult(call, width) {
  const out = call.result !== null && typeof call.result === 'object' ? call.result : {}
  if (call.tool === 'Edit' || call.tool === 'Write' || call.tool === 'MultiEdit') {
    const patch = Array.isArray(out.structuredPatch) ? out.structuredPatch : []
    const { added, removed } = countPatch(patch)
    if (patch.length === 0 && typeof out.content === 'string') {
      const lines = clean(out.content).trimEnd().split('\n')
      const digits = String(lines.length).length
      const body = lines.flatMap((line, at) =>
        wrapSegs([{ t: line, s: '' }], width, {
          first: [{ t: `  ${String(at + 1).padStart(digits)} `, s: S.gray, skip: true }, { t: '+ ', s: sgr(S.green, S.bold) }],
          hang: [{ t: ' '.repeat(digits + 5), s: '' }],
          isHard: true,
        }).map(r => ({ ...r, bg: S.addBg })),
      )
      return { summary: `new file · ${lines.length} lines`, body }
    }
    return { summary: added + removed === 0 ? 'no change' : `+${added} −${removed}`, body: diffRows(patch, width) }
  }

  if (call.tool === 'Bash') {
    const stdout = typeof out.stdout === 'string' ? out.stdout : ''
    const stderr = typeof out.stderr === 'string' ? out.stderr : ''
    const fallback = stdout === '' && stderr === '' && call.result === undefined ? (call.text ?? '') : ''
    const parts = []
    if (lineCount(stdout + fallback) + lineCount(stderr) === 0) parts.push('no output')
    else parts.push(`${lineCount(stdout + fallback)} lines`)
    if (lineCount(stderr) > 0) parts.push(`${lineCount(stderr)} stderr`)
    if (out.interrupted === true) parts.push('interrupted')
    if (out.backgroundTaskId !== undefined) parts.push('background')
    const command = clean(call.input?.command ?? '')
    const body = []
    if (command !== '') {
      const first = [{ t: '  $ ', s: sgr(S.bold, S.yellow), skip: true }]
      for (const line of command.split('\n')) {
        body.push(...wrapSegs([{ t: line, s: S.bold }], width, { first: body.length === 0 ? first : [{ t: '    ', s: '', skip: true }], hang: [{ t: '    ', s: '' }], isHard: true }))
      }
    }
    if ((stdout + fallback).trim() !== '') body.push(...plainRows(stdout + fallback, width, S.dim))
    if (stderr.trim() !== '') body.push(...plainRows(stderr, width, S.red))
    return { summary: parts.join(' · '), body }
  }

  const text = clean(call.text ?? '').trim()
  const count = lineCount(text)
  return { summary: count <= 1 ? 'done' : `${count} lines`, body: text === '' ? [] : plainRows(text, width, S.dim) }
}

/** The row the clean view draws for a run of tool calls: how many, of which tools. */
function hiddenRow(calls, width) {
  const counts = new Map()
  for (const call of calls) counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1)
  const tools = [...counts].map(([tool, count]) => (count === 1 ? tool : `${count} ${tool}`)).join(', ')
  const errors = calls.filter(call => call.isError).length
  const text = `⋯ ${calls.length} tool ${calls.length === 1 ? 'call' : 'calls'} · ${tools}`
  const tail = errors === 0 ? '' : ` · ${errors} ${errors === 1 ? 'error' : 'errors'}`
  // When the hidden calls were made: the first's time to the last's, at the edge.
  const times = calls.map(call => stampText(call.time)).filter(stamp => stamp !== '')
  // A run that went past midnight says by how many days: '23:50:10–00:10:02 +1'.
  const days = daysBetween(calls[0].time, calls.at(-1).time)
  const range = times.length === 0 ? '' : times[0] === times.at(-1) && days === 0 ? times[0] : `${times[0]}–${times.at(-1)}`
  const stamp = days > 0 && range !== '' ? `${range} +${days}` : range
  const segs = room => [{ t: truncate(text, Math.max(8, room)), s: S.gray }, ...(tail === '' ? [] : [{ t: tail, s: S.red }])]
  // Where the times do not fit beside the count, the row is the count alone.
  const timed = stamp === '' ? undefined : stamped(segs(width - textWidth(tail) - stampRoom(stamp)), stamp, width)
  return { time: calls[0].time, segs: timed ?? segs(width - textWidth(tail)) }
}

const DIFF_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/** What the fold keys group a call under: a file's diff, a shell run, or neither. */
const callKind = call => (DIFF_TOOLS.has(call.tool) ? 'diff' : call.tool === 'Bash' ? 'bash' : 'other')

/** A tool call as rows: its summary, and beneath it the result when unfolded. */
function callRows(call, stored, width) {
  const label = callLabel(call)
  const stamp = stampText(call.time)
  // Set apart from Claude's prose by color: the tool's name in the tool
  // color, its argument and summary gray; red throughout for an error.
  const summaryRow = (mark, tail, isUnfolded, isError = false) => {
    const fitted = fitLabel(label, tail, width - stampRoom(stamp))
    const name = fitted.startsWith(call.tool) ? call.tool : ''
    const tone = isError ? S.red : S.tool
    const rest = isError ? S.red : S.gray
    const segs = [
      { t: `${mark} `, s: tone, skip: true },
      { t: name, s: sgr(tone, isUnfolded ? S.bold : '') },
      { t: `${fitted.slice(name.length)} · ${tail}`, s: rest },
    ]
    // When it was called, at the row's end.
    return stamp === '' ? segs : (stamped(segs, stamp, width) ?? segs)
  }
  const head = (mark, tail, isUnfolded, isError) => ({
    segs: summaryRow(mark, tail, isUnfolded, isError),
    call: { id: call.id, isUnfolded, kind: callKind(call) },
  })

  if (call.isError) {
    const isUnfolded = stored ?? true
    return [
      head(isUnfolded ? '▾' : '▸', 'error', isUnfolded, true),
      ...(isUnfolded ? capped(plainRows(call.text === '' ? 'failed' : call.text, width, S.red)) : []),
    ]
  }
  if (!call.isAnswered) return [{ segs: summaryRow('•', 'running…', false) }]

  const { summary, body } = callResult(call, width)
  if (body.length === 0) return [{ segs: summaryRow('•', summary, false) }]
  const isUnfolded = stored ?? false
  return [head(isUnfolded ? '▾' : '▸', summary, isUnfolded), ...(isUnfolded ? capped(body) : [])]
}

/** An entry as plain text for the clipboard: prose as written, a call with its result. */
function copyText(entry) {
  if (entry.kind !== 'call') return entry.text
  const out = entry.result !== null && typeof entry.result === 'object' ? entry.result : {}
  const input = entry.input ?? {}
  if (entry.tool === 'Bash') {
    const output = entry.isError
      ? entry.text
      : [out.stdout, out.stderr].filter(part => typeof part === 'string' && part.trim() !== '').join('\n') || entry.text
    return `$ ${input.command ?? ''}\n${output ?? ''}`.trimEnd()
  }
  if (Array.isArray(out.structuredPatch) && out.structuredPatch.length > 0) {
    const file = out.filePath ?? input.file_path ?? ''
    const hunks = out.structuredPatch.map(
      hunk => `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${(hunk.lines ?? []).join('\n')}`,
    )
    return `--- ${file}\n+++ ${file}\n${hunks.join('\n')}`
  }
  if (typeof out.content === 'string' && !entry.isError) return out.content
  return `${callLabel(entry)}\n${entry.text ?? ''}`.trimEnd()
}

/**
 * Puts text on the clipboard: by OSC 52, which reaches the person's own
 * terminal through a multiplexer and over ssh, and by a local tool where
 * this machine has a display of its own.
 */
function copyToClipboard(out, text) {
  out.write(`${ESC}]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`)
  const tools =
    process.platform === 'darwin'
      ? [['pbcopy']]
      : process.env.WAYLAND_DISPLAY
        ? [['wl-copy']]
        : process.env.DISPLAY
          ? [['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']]
          : []
  for (const [command, ...args] of tools) {
    const ran = spawnSync(command, args, { input: text, stdio: ['pipe', 'ignore', 'ignore'], timeout: 2000 })
    if (ran.status === 0) return
  }
}

// ───────────────────────────── transcript ─────────────────────────────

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
function promptText(text) {
  const command = COMMAND.exec(text)
  if (command !== null) return `${command[1]} ${command[2] ?? ''}`.trim()
  return text.replace(/<([a-z][a-z0-9-]*)>[\s\S]*?<\/\1>/g, '').trim()
}

/** A user row that carries tool results, not a prompt. */
function isResult(record) {
  const content = record.message.content
  return record.type === 'user' && Array.isArray(content) && content.some(block => block?.type === 'tool_result')
}

function blockText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => (block?.type === 'text' ? (block.text ?? '') : block?.type === 'image' ? '[image]' : '')).join('\n')
}

/** The conversation read off a transcript file, kept current by `poll`. */
class Transcript {
  constructor(resolve, liveFile, streamFile) {
    this.resolve = resolve
    this.file = undefined
    this.liveFile = liveFile
    /** Entries the live file has and the transcript not yet, of its newest turn. */
    this.live = []
    this.streamFile = streamFile
    /** Claude's answer as it streams, the texts the transcript does not hold yet. */
    this.streaming = []
    this.reset()
  }

  reset() {
    this.offset = 0
    this.partial = ''
    this.seen = new Set()
    /** { kind: 'prompt' | 'text' | 'call', ... } in transcript order. */
    this.entries = []
    this.calls = new Map()
    this.prompts = []
    /** Each row's parent, uuid to uuid: the rows of a conversation form a tree. */
    this.parents = new Map()
    /** The user and assistant rows taken, all branches', for a branch to be shown again. */
    this.records = []
    /** The last prompt or reply row taken: the branch shown ends there. */
    this.last = undefined
    /** Set when another branch took the shown one's place; the view clears it. */
    this.isBranched = false
  }

  /**
   * Stands the opener's snapshot of the conversation (SessionMessage[]) in
   * for a transcript that holds no prompt yet; the file's own replace it.
   */
  seed(messages) {
    this.seeded = messages
    this.entries = sessionEntries(messages)
    this.calls = new Map()
    this.prompts = []
    this.entries.forEach((entry, at) => {
      if (entry.kind === 'prompt') this.prompts.push(at)
    })
  }

  /** The entries shown: those the file (or the snapshot) holds, then what the live file has that they lack. */
  get shown() {
    return this.live.length === 0 && this.streaming.length === 0 ? this.entries : [...this.entries, ...this.live, ...this.streaming]
  }

  /** Reads what the file, the live file and the stream file gained; true when the conversation shown changed. */
  poll() {
    const isChanged = this.pollFile()
    const isLiveChanged = this.pollLive(isChanged) || isChanged
    return this.pollStream(isLiveChanged) || isLiveChanged
  }

  /**
   * Takes up the stream file: Claude's answer to the newest prompt as it
   * streams in, written by the opener. Its texts that the turn shown lacks
   * are shown after the rest; the opener removes the file when the turn ends.
   */
  pollStream(isChanged) {
    if (this.streamFile === undefined) return false
    let mtime
    try {
      mtime = fs.statSync(this.streamFile).mtimeMs
    } catch {}
    if (mtime !== this.streamMtime) {
      this.streamMtime = mtime
      this.streamData = undefined
      try {
        if (mtime !== undefined) this.streamData = JSON.parse(fs.readFileSync(this.streamFile, 'utf8'))
      } catch {}
    } else if (!isChanged) return false
    const was = this.streaming
    const data = this.streamData
    const texts = Array.isArray(data?.texts) ? data.texts.filter(text => typeof text === 'string' && text.trim() !== '') : []
    if (texts.length === 0 || !this.isNewestPrompt({ kind: 'prompt', text: data.prompt })) this.streaming = []
    else {
      const turn = [...this.entries.slice(this.prompts.at(-1) + 1), ...this.live]
      const held = turn.flatMap(entry => (entry.kind === 'text' ? [entry.text.trim()] : [])).join('\n')
      this.streaming = texts.filter(text => !held.includes(text.trim())).map(text => ({ kind: 'text', text }))
    }
    return was.length > 0 || this.streaming.length > 0
  }

  /**
   * Takes up the live file: the session's newest turn as it holds it, from
   * its prompt, written by the opener while a dialog waits. What of it the
   * transcript lacks is shown after the transcript's own; once it lacks
   * nothing, the file is removed.
   */
  pollLive(isFileChanged) {
    if (this.liveFile === undefined) return false
    let mtime
    try {
      mtime = fs.statSync(this.liveFile).mtimeMs
    } catch {}
    if (mtime !== this.liveMtime) {
      this.liveMtime = mtime
      this.liveTurns = undefined
      try {
        if (mtime !== undefined) this.liveTurns = liveTurns(JSON.parse(fs.readFileSync(this.liveFile, 'utf8')))
      } catch {}
    } else if (!isFileChanged) return false
    const was = this.live
    // The first form of the turn whose prompt is the transcript's newest.
    const turn = this.liveTurns?.find(entries => this.isNewestPrompt(entries[0]))
    this.live = turn === undefined ? [] : this.missing(turn)
    if (this.liveTurns !== undefined && this.live.length === 0) {
      // The transcript has caught up: the conversation is not left lying in a file.
      try {
        if (fs.statSync(this.liveFile).mtimeMs === mtime) fs.rmSync(this.liveFile, { force: true })
      } catch {}
      this.liveTurns = undefined
    }
    return was.length > 0 || this.live.length > 0
  }

  /** Whether `entry` is a prompt reading as the transcript's newest. */
  isNewestPrompt(entry) {
    const from = this.prompts.at(-1)
    return entry?.kind === 'prompt' && from !== undefined && this.entries[from].text === entry.text
  }

  /** The entries of `turn` (the newest prompt first) past the last one the transcript's newest turn holds. */
  missing(turn) {
    const held = this.entries.slice(this.prompts.at(-1) + 1)
    const ids = new Set(held.flatMap(entry => (entry.kind === 'call' ? [entry.id] : [])))
    const texts = new Set(held.flatMap(entry => (entry.kind === 'call' ? [] : [`${entry.kind}:${entry.text.trim()}`])))
    const rest = turn.slice(1)
    const last = rest.findLastIndex(entry => (entry.kind === 'call' ? ids.has(entry.id) : texts.has(`${entry.kind}:${entry.text.trim()}`)))
    return rest.slice(last + 1)
  }

  pollFile() {
    if (this.seeded === undefined) return this.read()
    // The file's rows are taken on their own; they stand once they hold a prompt.
    let size = -1
    try {
      size = this.file === undefined ? -1 : fs.statSync(this.file).size
    } catch {}
    if (this.file !== undefined && size === this.seededSize) return false
    this.seededSize = size
    const { seeded } = this
    this.seeded = undefined
    this.reset()
    this.read()
    if (this.prompts.length > 0) return true
    this.seed(seeded)
    return false
  }

  read() {
    this.file ??= this.resolve()
    if (this.file === undefined) return false
    let size
    try {
      size = fs.statSync(this.file).size
    } catch {
      // The session moved its transcript, as it does on entering or leaving
      // a worktree: it is looked for again. The file is the same, moved, so
      // what was read of it stands.
      this.file = this.resolve()
      if (this.file === undefined) return false
      try {
        size = fs.statSync(this.file).size
      } catch {
        return false
      }
    }
    if (size === this.offset) return false
    if (size < this.offset) this.reset()

    const fd = fs.openSync(this.file, 'r')
    try {
      const buffer = Buffer.alloc(size - this.offset)
      const got = fs.readSync(fd, buffer, 0, buffer.length, this.offset)
      this.offset += got
      this.partial += buffer.subarray(0, got).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }

    const lines = this.partial.split('\n')
    this.partial = lines.pop() ?? ''
    let isChanged = false
    for (const line of lines) {
      if (line === '') continue
      let record
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      if (this.take(record)) isChanged = true
    }
    return isChanged
  }

  take(record) {
    if (record.isSidechain === true) return false
    // A compaction's boundary has no parent; the row it follows is its logical one.
    if (record.uuid !== undefined) this.parents.set(record.uuid, record.parentUuid ?? record.logicalParentUuid)
    if (record.message === undefined) return false
    if (record.type !== 'user' && record.type !== 'assistant') return false
    if (record.uuid !== undefined) {
      if (this.seen.has(record.uuid)) return false
      this.seen.add(record.uuid)
    }
    this.records.push(record)
    // A tool's result hangs off its call, beside the rows that follow: it
    // starts no branch, and finds its call by id on whichever branch is shown.
    // A prompt or reply that does not follow the last one does: the
    // conversation was rewound to its parent, and goes on from there.
    if (record.uuid !== undefined && !isResult(record)) {
      if (this.last !== undefined && !this.descends(record.uuid, this.last)) {
        this.branch(record.uuid)
        return true
      }
      this.last = record.uuid
    }
    return this.show(record)
  }

  /** Whether `ancestor` is `uuid` or one of its parents. */
  descends(uuid, ancestor) {
    const passed = new Set()
    for (let at = uuid; at != null && !passed.has(at); at = this.parents.get(at)) {
      if (at === ancestor) return true
      passed.add(at)
    }
    return false
  }

  /** Shows the branch that ends at `leaf` in the place of the one shown. */
  branch(leaf) {
    const chain = new Set()
    for (let at = leaf; at != null && !chain.has(at); at = this.parents.get(at)) chain.add(at)
    this.entries = []
    this.calls = new Map()
    this.prompts = []
    for (const record of this.records) {
      if (record.uuid === undefined || isResult(record) || chain.has(record.uuid)) this.show(record)
    }
    this.last = leaf
    this.isBranched = true
  }

  /** Puts a user or assistant row in the entries; true when it added or answered one. */
  show(record) {
    const content = record.message.content
    const time = Date.parse(record.timestamp)

    if (record.type === 'assistant') {
      let isChanged = false
      for (const block of Array.isArray(content) ? content : []) {
        if (block.type === 'text' && (block.text ?? '').trim() !== '') {
          this.entries.push({ kind: 'text', text: block.text, time })
          isChanged = true
        } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim() !== '') {
          // What Claude notes between its tool calls: a thinking block holding
          // text. Its reasoning proper is one holding none.
          this.entries.push({ kind: 'thinking', text: block.thinking.trimEnd(), time })
          isChanged = true
        } else if (block.type === 'tool_use') {
          const call = { kind: 'call', id: block.id, tool: block.name, input: block.input ?? {}, isAnswered: false, isError: false, text: '', result: undefined, time }
          this.calls.set(block.id, call)
          this.entries.push(call)
          isChanged = true
        }
      }
      return isChanged
    }

    const results = Array.isArray(content) ? content.filter(block => block?.type === 'tool_result') : []
    if (results.length > 0) {
      for (const block of results) {
        const call = this.calls.get(block.tool_use_id)
        if (call === undefined) continue
        call.isAnswered = true
        call.isError = block.is_error === true
        call.text = blockText(block.content)
        call.result = results.length === 1 ? record.toolUseResult : undefined
      }
      return true
    }
    if (record.isMeta === true || record.isCompactSummary === true) return false
    const text = promptText(blockText(content))
    if (text === '') return false
    this.prompts.push(this.entries.length)
    this.entries.push({ kind: 'prompt', text, time })
    return true
  }
}

/** A conversation as the session holds it (SessionMessage[]) as entries: no times, no thinking. */
function sessionEntries(messages) {
  const entries = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message.role === 'user') {
      const text = (message.toolResults?.length ?? 0) > 0 ? '' : promptText(message.text ?? '')
      if (text !== '') entries.push({ kind: 'prompt', text })
      continue
    }
    if ((message.text ?? '').trim() !== '') entries.push({ kind: 'text', text: message.text })
    for (const use of message.toolUses ?? []) {
      entries.push({
        kind: 'call',
        id: use.tool_use_id,
        tool: use.tool,
        input: use.input ?? {},
        isAnswered: use.result !== undefined || use.text !== undefined || use.isError === true,
        isError: use.isError === true,
        text: use.text ?? '',
        result: use.result,
      })
    }
  }
  return entries
}

/**
 * The newest turn as a live file holds it, as entries, in the forms to try in
 * order: the Messages API's (thinking kept), then the session's messages.
 * A call put to the person, unanswered, may be missing from the API's form:
 * the session's word for it is added.
 */
function liveTurns(data) {
  if (Array.isArray(data)) return [sessionEntries(data)]
  const session = sessionEntries(data?.session)
  if (!Array.isArray(data?.api)) return [session]
  const reader = new Transcript(() => undefined)
  for (const message of data.api) {
    if (Array.isArray(message?.content)) reader.show({ type: message.role, message })
  }
  const ids = new Set(reader.entries.flatMap(entry => (entry.kind === 'call' ? [entry.id] : [])))
  return [[...reader.entries, ...session.filter(entry => entry.kind === 'call' && !ids.has(entry.id))], session]
}

/** The Claude config directory: `CLAUDE_CONFIG_DIR`, else ~/.claude. */
const configDir = () => process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude')

/** Where the views a person last chose are kept, for every session (the plugin's own pane reads it too). */
const STATE_FILE = () => path.join(configDir(), 'ccpopout-state.json')

/** The views last chosen: `{ isClean?, isThinkingHidden? }`, `{}` where none was. */
function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'))
    return state !== null && typeof state === 'object' ? state : {}
  } catch {
    return {}
  }
}

function writeState(patch) {
  try {
    fs.writeFileSync(STATE_FILE(), `${JSON.stringify({ ...readState(), ...patch })}\n`)
  } catch {}
}

function transcriptResolver(args) {
  if (args.file !== undefined) return () => args.file
  const base = path.join(configDir(), 'projects')
  const name = `${args.session}.jsonl`
  return () => {
    if (args.cwd !== undefined) {
      const direct = path.join(base, args.cwd.replace(/[^a-zA-Z0-9]/g, '-'), name)
      if (fs.existsSync(direct)) return direct
    }
    try {
      for (const dir of fs.readdirSync(base)) {
        const found = path.join(base, dir, name)
        if (fs.existsSync(found)) return found
      }
    } catch {}
    return undefined
  }
}

// ───────────────────────────── the view ─────────────────────────────

const NAV = [
  { key: 'p', label: '◂ older' },
  { key: 'n', label: 'newer ▸' },
  { key: 'e', label: 'expand' },
  { key: 'a', label: 'open all' },
  { key: 'A', label: 'fold all' },
  { key: 'z', label: 'clean' },
  { key: 't', label: 'hide 💭' },
  { key: '?', label: 'help' },
  { key: 'q', label: 'close' },
]

const HELP = [
  ['Messages', [
    ['p   n', 'older, newer message of yours'],
    ['e', 'show or hide the whole message'],
  ]],
  ['Items (Claude\'s replies and tool calls)', [
    ['↑   ↓', 'previous, next item'],
    ['shift+tab  tab', 'the same'],
    ['→   ←', 'open, fold the item'],
    ['o  enter', 'open or fold the item'],
    ['c', 'copy the item (a call: its command or diff, and output)'],
    ['click', 'pick the item; on its first row, open or fold it'],
    ['drag', 'select text: copied when the button is let go'],
    ['double click', 'select the word, and copy it'],
  ]],
  ['Scrolling', [
    ['k   j', 'one row up, down'],
    ['K  u  PgUp', 'half a page up'],
    ['J  d  PgDn  space', 'half a page down'],
    ['g  Home', 'top'],
    ['G  End', 'bottom, and follow new output'],
    ['wheel', 'as k and j, a step for each the terminal sends'],
  ]],
  ['All at once', [
    ['a   A', 'open, fold everything: tool calls (errors too), replies, thinking'],
    ['f   F', 'open, fold the diffs (Edit, Write)'],
    ['b   B', 'open, fold the Bash output'],
    ['r   R', 'open, fold Claude\'s replies and thinking'],
    ['z', 'clean view: hide the tool calls, or show them again'],
    ['t', 'hide Claude\'s thinking (💭) between the calls, or show it again'],
  ]],
  ['Other', [
    ['s', 'Claude Code\'s colors for Claude\'s words, or ccpopout\'s own'],
    ['m', 'mouse off or on (off: the terminal\'s own selection)'],
    ['ctrl+l', 'redraw'],
    ['?  h', 'this help'],
    ['q  esc', 'close'],
  ]],
]

/** The plugin's version off its manifest; '' when it cannot be read. */
function pluginVersion() {
  try {
    const manifest = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'plugin.json')
    const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    return typeof version === 'string' ? version : ''
  } catch {
    return ''
  }
}

const VERSION = pluginVersion()

function helpRows(width) {
  const keys = Math.max(...HELP.flatMap(([, items]) => items.map(([key]) => textWidth(key))))
  const rows = []
  for (const [title, items] of HELP) {
    if (rows.length > 0) rows.push(row())
    rows.push(row(`  ${title}`, sgr(S.bold, S.magenta)))
    for (const [key, text] of items) {
      const first = [{ t: `    ${key.padEnd(keys)}   `, s: sgr(S.bold, S.cyan) }]
      rows.push(...wrapSegs([{ t: text, s: '' }], width, { first, hang: [{ t: ' '.repeat(keys + 7), s: '' }] }))
    }
  }
  return rows
}

const SCROLL_KEYS = new Set(['k', 'up', 'j', 'down', 'u', 'K', 'pageup', 'd', 'J', 'space', 'pagedown', 'g', 'home', 'G', 'end', 'm'])

class View {
  constructor(transcript, out) {
    this.transcript = transcript
    this.out = out
    /** The prompt shown, by its place among the prompts; newest while `isNewest`. */
    this.turn = 0
    this.isNewest = true
    this.isExpanded = false
    this.scroll = 0
    /** Holds the window at the end as the turn grows. */
    this.isFollowing = false
    this.isMouseOn = true
    /** The clean view: tool calls hidden, Claude's words alone. */
    this.isClean = false
    /** Claude's thinking between its tool calls left out. */
    this.isThinkingHidden = false
    this.folds = new Map()
    /** Where each turn shown before was left, by its place among the prompts: `show` returns there. */
    this.places = new Map()
    /** Called with the views to keep (clean, thinking hidden) when one changes. */
    this.onViews = undefined
    /** The last press let go in place: where and when, and how to undo what it did, for a second to make it a double click. */
    this.lastClick = undefined
    /** The item under the cursor: its place among the turn's entries after the prompt. */
    this.cursor = 0
    /** A line in the rule for a moment (what `c` copied), and when it goes. */
    this.notice = ''
    this.noticeUntil = 0
    this.rows = undefined
    this.rowsWidth = 0
    this.hits = []
    /** While set, the help stands in for the turn; `scroll` is kept aside. */
    this.isHelp = false
    this.turnScroll = 0
    /** Where the mouse was last, and what of the header it was over when last drawn. */
    this.pointer = undefined
    this.hovered = ''
    /** The row the window started at when the turn was last drawn. */
    this.drawnScroll = 0
    /** Where the turn stood before `z` or `t`, while nothing was done since: the same key returns there. */
    this.back = undefined
    /** Where the turn stood before `e` showed the whole message: folding it returns there. */
    this.expandBack = undefined
    /** Where the button went down, until it is let go. */
    this.pressed = undefined
    /** A drag's two ends in screen cells, from 1: where it began, where the mouse is. */
    this.selection = undefined
    /** The rows last drawn as text, each with the cells a selection leaves out and how it joins the row before. */
    this.plain = []
  }

  get columns() {
    return Math.max(20, this.out.columns ?? 80)
  }

  get windowRows() {
    return Math.max(1, (this.out.rows ?? 24) - this.headerRows)
  }

  /** The keys row, the message's rows, the rule. */
  get headerRows() {
    return this.titleRows().length + 2
  }

  /** The message as the header shows it: its first rows, marked when cut. */
  titleRows() {
    const width = this.columns - 2 - stampRoom(this.titleStamp())
    if (this.isHelp) return [`${`ccpopout ${VERSION}`.trimEnd()} · Keys · any key returns`]
    const prompt = this.entries()[0]
    if (prompt === undefined) {
      return [this.transcript.file === undefined ? 'Waiting for the session to write its transcript…' : 'No messages yet.']
    }
    const text = `${this.turn + 1}/${this.count} › ${clean(prompt.text)}`
    const all = text
      .split('\n')
      .filter(line => line.trim() !== '')
      .flatMap(line => wrapSegs([{ t: line, s: '' }], width).map(wrapped => wrapped.segs.map(seg => seg.t).join('')))
    const most = this.isExpanded || (this.out.rows ?? 24) < ROOMY_ROWS ? 1 : TITLE_ROWS
    if (all.length <= most) return all
    const rows = all.slice(0, most)
    if (!this.isExpanded) {
      const last = rows[most - 1]
      rows[most - 1] = textWidth(last) + 2 > width ? truncate(`${last}  `, width) : `${last} …`
    }
    return rows
  }

  /**
   * When the message shown was sent, for the header's right edge: its day too
   * when that is not today; '' for none, or where the header is too narrow.
   */
  titleStamp() {
    const time = this.isHelp ? undefined : this.entries()[0]?.time
    const stamp = stampText(time)
    if (stamp === '') return ''
    const text = dayOf(time) === dayOf(Date.now()) ? stamp : `${dayText(time)} ${stamp}`
    return this.columns - 2 - stampRoom(text) < 24 ? '' : text
  }

  get count() {
    return this.transcript.prompts.length
  }

  changed() {
    // On another branch the turns and items are others: the newest is shown
    // from its top, and the replies' folds, kept by place, are dropped.
    const isBranched = this.transcript.isBranched
    this.transcript.isBranched = false
    if (isBranched) {
      for (const id of this.folds.keys()) if (id.startsWith('text:')) this.folds.delete(id)
      this.places.clear()
      this.rows = undefined
    }
    if (this.isNewest || isBranched) {
      const newest = Math.max(0, this.count - 1)
      if (newest !== this.turn || isBranched) this.show(newest)
    }
    // Following, a cursor on the last item stays on the last as more arrives.
    const lastItem = rows => rows?.findLast(line => line.item !== undefined)?.item
    const isOnLast = this.isFollowing && !this.isHelp && this.cursor === lastItem(this.rows)
    this.rows = undefined
    if (isOnLast) this.cursor = lastItem(this.build()) ?? this.cursor
  }

  /**
   * Shows the turn `turn`: where it was left, when it was shown before, the
   * cursor's item on the row of the screen it was on; else from its top.
   */
  show(turn) {
    const to = Math.max(0, Math.min(this.count - 1, turn))
    this.isNewest = to >= this.count - 1
    if (to === this.turn && this.rows !== undefined) return
    if (this.rows !== undefined && !this.isHelp && !this.isExpanded) {
      const scroll = Math.min(this.scroll, this.maxScroll)
      const first = this.rows.findIndex(line => line.item === this.cursor)
      this.places.set(this.turn, { scroll, cursor: this.cursor, offset: first === -1 ? undefined : first - scroll, isFollowing: this.isFollowing })
    }
    this.turn = to
    this.isExpanded = false
    this.expandBack = undefined
    this.back = undefined
    this.isFollowing = false
    this.scroll = 0
    this.cursor = 0
    this.rows = undefined
    const place = this.places.get(to)
    if (place === undefined || this.isHelp) return
    this.cursor = place.cursor
    this.isFollowing = place.isFollowing
    this.scroll = place.scroll
    // The rows may be others now (the clean view, a new width): the cursor's item keeps its row of the screen.
    const rows = this.build()
    const items = this.items()
    if (!items.includes(this.cursor)) this.cursor = items.find(item => item > this.cursor) ?? items.at(-1) ?? 0
    const first = rows.findIndex(line => line.item === this.cursor)
    if (first !== -1 && place.offset !== undefined) this.scroll = Math.max(0, Math.min(this.maxScroll, first - place.offset))
  }

  /** The items the turn's rows show, in order. */
  items() {
    return [...new Set(this.build().flatMap(line => (line.item === undefined ? [] : [line.item])))]
  }

  /** The entries of the turn shown: its prompt first. */
  entries() {
    const { prompts, shown: entries } = this.transcript
    if (prompts.length === 0) return []
    return entries.slice(prompts[this.turn], prompts[this.turn + 1] ?? entries.length)
  }

  /** The turn's calls that fold, in order. */
  foldable() {
    if (this.isHelp) return []
    return this.build().flatMap(line => (line.call === undefined ? [] : [line.call]))
  }

  build() {
    let width = this.columns
    if (this.rows !== undefined && this.rowsWidth === width) return this.rows
    if (this.isHelp) {
      this.rows = helpRows(width - BAR)
      this.rowsWidth = width
      return this.rows
    }
    const [prompt, ...rest] = this.entries()
    const first = this.transcript.prompts[this.turn] ?? 0
    const rows = []
    // Two cells on the left are the cursor's: the bar beside the item it is on.
    const full = width
    width -= GUTTER + BAR
    if (prompt !== undefined && this.isExpanded) {
      // The whole message on the header's ground, set apart from the turn; a press on it folds it again.
      const pad = [{ t: ' ', s: '', skip: true }]
      rows.push({ segs: [], bg: S.headerBg, isPrompt: true })
      for (const line of clean(prompt.text).split('\n')) {
        for (const wrapped of wrapSegs([{ t: line, s: S.bold }], width - 2, { first: pad, hang: pad })) rows.push({ ...wrapped, bg: S.headerBg, isPrompt: true })
      }
      rows.push({ segs: [], bg: S.headerBg, isPrompt: true })
      rows.push(row())
    }
    // The clean view leaves Claude's words alone: each run of tool calls
    // between them is one row saying how many there were.
    let hidden = []
    // Where what follows was written on another day than what came before, a
    // rule names the day. A run of hidden calls is of the day it began on.
    let day = dayOf(prompt?.time)
    const newDay = time => {
      const to = dayOf(time)
      if (to === undefined) return
      if (day !== undefined && to !== day) {
        if (rows.length > 0 && rows.at(-1).segs.length > 0) rows.push(row())
        rows.push(dayRow(time, width))
      }
      day = to
    }
    const flush = () => {
      if (hidden.length === 0) return
      newDay(hidden[0].time)
      rows.push(hiddenRow(hidden, width))
      hidden = []
    }
    rest.forEach((entry, item) => {
      if (entry.kind === 'call' && this.isClean) return hidden.push(entry)
      if (entry.kind === 'thinking' && this.isThinkingHidden) return
      flush()
      newDay(entry.time)
      const from = rows.length
      if (entry.kind === 'text' || entry.kind === 'thinking') {
        if (rows.length > 0 && rows.at(-1).segs.length > 0) rows.push(row())
        // Claude's own words: a bullet on the first row, the rest under it.
        // A reply of several rows folds to its first, as a call does.
        // Its thinking is set apart: a thought bubble for the bullet, gray italics.
        const isThinking = entry.kind === 'thinking'
        const mark = isThinking ? '💭 ' : '● '
        const pad = ' '.repeat(textWidth(mark))
        // Folded, the bubble stays beside the fold's mark: the rows leave room for both.
        const foldedMark = isThinking ? `▸ ${mark}` : '▸ '
        const foldedPad = ' '.repeat(textWidth(foldedMark))
        let prose = proseRows(entry.text, width - foldedPad.length)
        if (isThinking) prose = prose.map(line => ({ ...line, segs: line.segs.map(seg => ({ ...seg, s: sgr(S.thought, S.italic, seg.s) })) }))
        const id = `text:${first + 1 + item}`
        const isUnfolded = this.folds.get(id) ?? true
        const fold = prose.length > FOLDED_ROWS ? { id, isUnfolded, kind: 'text' } : undefined
        const stamp = stampText(entry.time)
        if (fold !== undefined && !isUnfolded) {
          // Folded, its first rows of text stay, the last saying how much there is.
          const kept = prose.filter(line => line.segs.length > 0).slice(0, FOLDED_ROWS)
          const tail = ` · ${prose.length} lines`
          kept.forEach((line, at) => {
            const lead = at === 0 ? { t: foldedMark, s: S.bold, skip: true } : { t: foldedPad, s: '', skip: true }
            const isLast = at === kept.length - 1
            const segs = isLast ? [...cutSegs(line.segs, Math.max(8, width - foldedPad.length - textWidth(tail) - stampRoom(stamp))), { t: tail, s: S.gray, skip: true }] : line.segs
            rows.push({ ...line, item, call: at === 0 ? fold : undefined, segs: [lead, ...segs] })
          })
        } else {
          prose.forEach((line, at) => {
            const lead = at === 0 ? { t: mark, s: S.bold, skip: true } : { t: pad, s: '', skip: true }
            rows.push({ ...line, item, call: at === 0 ? fold : undefined, segs: [lead, ...line.segs] })
          })
        }
        if (stamp !== '') {
          // When it was written: at the end of its last row, or on one of its own.
          const last = rows.at(-1)
          const segs = stamped(last.segs, stamp, width)
          if (segs !== undefined) last.segs = segs
          else rows.push({ item, segs: stamped([], stamp, width) ?? [] })
        }
        rows.push(row())
      } else if (entry.kind === 'call') {
        for (const line of callRows(entry, this.folds.get(entry.id), width)) rows.push({ ...line, item })
      }
      // When each row was written: the rule over the window names the day of its top one.
      for (let at = from; at < rows.length; at++) rows[at].time ??= entry.time
    })
    flush()
    while (rows.length > 0 && rows.at(-1).segs.length === 0) rows.pop()
    if (rows.length === 0 && prompt !== undefined) rows.push(row('Claude has not answered this message yet.', S.dim))
    this.rows = rows
    this.rowsWidth = full
    return rows
  }

  /** The row of the window being read, from 0: about a third of the way down, where the eye rests. */
  get readRow() {
    return Math.max(0, Math.floor((this.windowRows - 1) * READ_SHARE))
  }

  /** The blank rows past the turn's last, so the last item comes to the row being read too. */
  get tailRows() {
    return this.isHelp ? 0 : this.windowRows - 1 - this.readRow
  }

  /** The window's place with the turn's last row at its foot: where following holds it. */
  get endScroll() {
    return Math.max(0, this.build().length - this.windowRows)
  }

  get maxScroll() {
    return Math.max(0, this.build().length + this.tailRows - this.windowRows)
  }

  /** Moves the window `by` rows, the cursor to the item at the row being read. */
  scrollBy(by) {
    this.back = undefined
    const max = this.maxScroll
    const from = Math.min(this.scroll, max)
    this.scroll = Math.max(0, Math.min(max, from + by))
    this.isFollowing = by > 0 && this.isFollowing && this.scroll >= this.endScroll
    // Following, the window is held at the turn's end and the cursor where it is.
    if (this.isHelp || this.isFollowing || this.scroll === from) return
    this.cursor = this.middleItem() ?? this.cursor
  }

  /**
   * `j` and `k`, and the wheel. With the window at the turn's top, `j` takes
   * the cursor to the next item while that item starts no lower than the row
   * being read, and `k` to the one before (the window cannot move up);
   * elsewhere they scroll a row, the cursor to the item at the row being read.
   * A long item is so read row by row: the next one past the row being read
   * would take the window over the rest of it.
   */
  rowKey(step) {
    if (!this.isHelp && !this.isFollowing && Math.min(this.scroll, this.maxScroll) === 0) {
      const items = this.items()
      const at = items.indexOf(this.cursor)
      const next = items[at + 1]
      const first = next === undefined || at === -1 ? -1 : this.build().findIndex(line => line.item === next)
      const isShort = step > 0 ? first !== -1 && first <= this.readRow : at > 0
      if (isShort) {
        this.back = undefined
        return this.move(step)
      }
    }
    this.scrollBy(step)
  }

  /** The item at the row being read, or the one nearest it (the one above, of two as near). */
  middleItem() {
    const rows = this.build()
    const middle = this.scroll + this.readRow
    for (let away = 0; away <= Math.max(middle, rows.length); away++) {
      const item = rows[middle - away]?.item ?? rows[middle + away]?.item
      if (item !== undefined) return item
    }
    return undefined
  }

  /** The call under the cursor when it folds; undefined on prose or a call with nothing to show. */
  cursorCall() {
    if (this.isHelp) return undefined
    return this.build().find(line => line.item === this.cursor && line.call !== undefined)?.call
  }

  /** Opens (true), folds (false) or toggles (undefined) the call under the cursor. */
  fold(isUnfolded) {
    const call = this.cursorCall()
    if (call === undefined || call.isUnfolded === isUnfolded) return
    this.folds.set(call.id, isUnfolded ?? !call.isUnfolded)
    this.rows = undefined
    this.reveal()
  }

  /** Scrolls so the item under the cursor shows: whole when it fits, else its top. */
  reveal() {
    const rows = this.build()
    const first = rows.findIndex(line => line.item === this.cursor)
    if (first === -1) return
    const last = rows.findLastIndex(line => line.item === this.cursor)
    const scroll = Math.min(this.scroll, this.maxScroll)
    if (first < scroll) this.scroll = first
    else if (last >= scroll + this.windowRows) this.scroll = Math.min(first, last - this.windowRows + 1)
    else return
    this.isFollowing = false
  }

  /** The window's place with the first row of the item under the cursor at the row being read. */
  reach() {
    const first = this.build().findIndex(line => line.item === this.cursor)
    return Math.max(0, Math.min(this.maxScroll, first - this.readRow))
  }

  /** Moves the window to `to`, as the cursor's keys do: following ends where it moves. */
  scrollTo(to) {
    if (to === (this.isFollowing ? this.endScroll : Math.min(this.scroll, this.maxScroll))) return
    this.scroll = to
    this.isFollowing = false
  }

  /**
   * Runs a change to the turn's rows, the cursor's item kept on the row of the
   * screen it was on (the window starting at `scroll`). A cursor on an item the
   * change hid comes to the item after it, or the last.
   */
  anchored(change, scroll = Math.min(this.scroll, this.maxScroll)) {
    const before = this.isHelp ? -1 : (this.rows ?? this.build()).findIndex(line => line.item === this.cursor)
    change()
    this.rows = undefined
    if (this.isHelp) return
    const rows = this.build()
    const items = this.items()
    if (!items.includes(this.cursor)) this.cursor = items.find(item => item > this.cursor) ?? items.at(-1) ?? 0
    const first = rows.findIndex(line => line.item === this.cursor)
    if (before === -1 || first === -1) return this.reveal()
    // Following, the window stays at the end.
    if (this.isFollowing) return
    this.scroll = Math.max(0, Math.min(this.maxScroll, first - (before - scroll)))
    const last = rows.findLastIndex(line => line.item === this.cursor)
    if (last < this.scroll || first >= this.scroll + this.windowRows) this.reveal()
  }

  /**
   * `z` hides or shows the tool calls, `t` the thinking. Pressed again with
   * nothing done between (`back`), the turn is where it was.
   */
  toggle(key, back) {
    const flip = () => {
      if (key === 'z') this.isClean = !this.isClean
      else this.isThinkingHidden = !this.isThinkingHidden
      // Kept for the next run, and every session's.
      this.onViews?.({ isClean: this.isClean, isThinkingHidden: this.isThinkingHidden })
    }
    if (back?.key === key) {
      flip()
      this.rows = undefined
      this.scroll = back.scroll
      this.cursor = back.cursor
      this.isFollowing = back.isFollowing
      return
    }
    const at = { key, scroll: Math.min(this.scroll, this.maxScroll), cursor: this.cursor, isFollowing: this.isFollowing }
    this.anchored(flip)
    this.back = at
  }

  /** Moves the cursor an item up or down, the item's first row to the row being read. */
  move(step) {
    const rows = this.build()
    const items = this.items()
    if (items.length === 0) return
    const scroll = Math.min(this.scroll, this.maxScroll)
    const shown = rows.slice(scroll, scroll + this.windowRows)
    if (!shown.some(line => line.item === this.cursor)) {
      // Scrolled out of sight: the cursor comes to what is on screen.
      const near = (step > 0 ? shown : shown.toReversed()).find(line => line.item !== undefined)
      if (near !== undefined) {
        this.cursor = near.item
        return this.scrollTo(this.reach())
      }
    }
    const at = items.indexOf(this.cursor)
    let next
    if (at !== -1) next = at + step
    else next = step > 0 ? items.findIndex(item => item > this.cursor) : items.findLastIndex(item => item < this.cursor)
    if (next < 0 || next >= items.length) {
      // At either end the window still moves, so the first and last rows are reached.
      const { cursor } = this
      this.scrollBy(step)
      this.cursor = cursor
      return
    }
    this.cursor = items[next]
    this.scrollTo(this.reach())
  }

  copy() {
    const entry = this.entries()[this.cursor + 1]
    if (entry === undefined || this.isHelp) return
    this.copied(copyText(entry))
  }

  copied(text) {
    copyToClipboard(this.out, text)
    const lines = text.split('\n').length
    this.notice = ` copied · ${lines} ${lines === 1 ? 'line' : 'lines'} `
    this.noticeUntil = Date.now() + 2000
  }

  /** True when the notice has run its time and the rule is to be redrawn. */
  expire() {
    if (this.notice === '' || Date.now() < this.noticeUntil) return false
    this.notice = ''
    return true
  }

  /** Opens or folds everything of the turn that folds (calls, replies, thinking), or what is of one kind. */
  foldAll(isUnfolded, kind) {
    this.anchored(() => {
      for (const call of this.foldable()) {
        if (kind === undefined || call.kind === kind) this.folds.set(call.id, isUnfolded)
      }
    })
  }

  help(isShown) {
    if (isShown === this.isHelp) return
    if (isShown) this.turnScroll = this.scroll
    this.isHelp = isShown
    this.scroll = isShown ? 0 : this.turnScroll
    if (isShown) this.isFollowing = false
    this.rows = undefined
  }

  key(name) {
    // The page keys move half the window: what was read stays in sight.
    const page = Math.max(1, this.windowRows >> 1)
    const { back } = this
    this.back = undefined
    if (name === '?' || name === 'h') return this.help(!this.isHelp)
    if (this.isHelp && !SCROLL_KEYS.has(name)) return this.help(false)
    if (this.isHelp && (name === 'up' || name === 'down')) return this.scrollBy(name === 'up' ? -1 : 1)
    switch (name) {
      case 'p':
        return this.show(this.turn - 1)
      case 'n':
        return this.show(this.turn + 1)
      case 'up':
      case 'shift+tab':
        return this.move(-1)
      case 'down':
      case 'tab':
        return this.move(1)
      case 'right':
        return this.fold(true)
      case 'left':
        return this.fold(false)
      case 'c':
        return this.copy()
      case 's':
        // Claude Code's colors or ccpopout's own, kept as the views are.
        this.anchored(() => {
          prose.isClaude = !prose.isClaude
        })
        this.onViews?.({ isClaudeColors: prose.isClaude, claudeColorsSetting: this.claudeColorsSetting })
        return
      case 'z':
      case 't':
        return this.toggle(name, back)
      case 'e': {
        // The whole message is read from its top; folded again, the turn is where it was.
        const to = this.isExpanded ? this.expandBack : undefined
        this.expandBack = this.isExpanded ? undefined : { scroll: Math.min(this.scroll, this.maxScroll), cursor: this.cursor, isFollowing: this.isFollowing }
        this.isExpanded = !this.isExpanded
        this.scroll = to?.scroll ?? 0
        this.cursor = to?.cursor ?? this.cursor
        this.isFollowing = to?.isFollowing ?? false
        this.rows = undefined
        return
      }
      case 'k':
        return this.rowKey(-1)
      case 'j':
        return this.rowKey(1)
      case 'u':
      case 'K':
      case 'pageup':
        return this.scrollBy(-page)
      case 'd':
      case 'J':
      case 'space':
      case 'pagedown':
        return this.scrollBy(page)
      case 'g':
      case 'home':
        this.isFollowing = false
        this.scroll = 0
        this.cursor = this.build().find(line => line.item !== undefined)?.item ?? 0
        return
      case 'G':
      case 'end':
        this.isFollowing = true
        this.scroll = this.endScroll
        this.cursor = this.build().findLast(line => line.item !== undefined)?.item ?? 0
        return
      case 'enter':
      case 'o':
        return this.fold(undefined)
      case 'a':
        return this.foldAll(true)
      case 'A':
        return this.foldAll(false)
      case 'f':
        return this.foldAll(true, 'diff')
      case 'F':
        return this.foldAll(false, 'diff')
      case 'b':
        return this.foldAll(true, 'bash')
      case 'B':
        return this.foldAll(false, 'bash')
      case 'r':
        return this.foldAll(true, 'text')
      case 'R':
        return this.foldAll(false, 'text')
      case 'm':
        this.isMouseOn = !this.isMouseOn
        this.out.write(this.isMouseOn ? MOUSE_ON : MOUSE_OFF)
        return
    }
  }

  /** What of the header the mouse is over: a key of the keys row, 'title' for the message, '' for neither. */
  over() {
    if (this.pointer === undefined || !this.isMouseOn) return ''
    const { x, y } = this.pointer
    if (y === 1) {
      const hit = this.hits.find(found => x >= found.from && x < found.to)
      return hit === undefined || hit.isOff ? '' : hit.key
    }
    return !this.isHelp && this.count > 0 && y < this.headerRows ? 'title' : ''
  }

  /** The mouse moved; true when what it is over changed, and the header is to be redrawn. */
  point(x, y) {
    this.pointer = { x, y }
    return this.over() !== this.hovered
  }

  /** The cells of screen row `y` the selection covers, from 0 and up to; undefined for none. */
  span(y) {
    const drag = this.selection
    if (drag === undefined) return undefined
    const isForward = drag.from.y < drag.to.y || (drag.from.y === drag.to.y && drag.from.x <= drag.to.x)
    const [first, last] = isForward ? [drag.from, drag.to] : [drag.to, drag.from]
    const row = this.plain[y - 1]
    if (row === undefined || y < first.y || y > last.y) return undefined
    return [y === first.y ? first.x - 1 : 0, y === last.y ? last.x : Infinity]
  }

  /**
   * What the selection holds: the text of its rows without what the layout
   * put there (indents, marks, times), a wrapped line whole again; '' for nothing.
   */
  selectionText() {
    let text
    this.plain.forEach((row, at) => {
      const span = this.span(at + 1)
      if (span === undefined || row.isLayout) return
      const cut = cellRuns(row.text, span[0], span[1], row.skips).map(run => run.text).join('').trimEnd()
      text = text === undefined ? cut : `${text}${row.glue ?? '\n'}${cut}`
    })
    return (text ?? '').trim() === '' ? '' : text
  }

  /** The button went down: the keys row answers at once, the rest when it is let go. */
  press(x, y) {
    this.selection = undefined
    this.pressed = undefined
    if (y === 1) return this.click(x, y)
    this.pressed = { x, y, at: Date.now() }
  }

  /** The mouse moved, the button held or not; true when the selection changed. */
  drag(x, y, isHeld) {
    if (!isHeld) this.pressed = undefined
    if (this.pressed === undefined) return false
    if (this.selection === undefined && x === this.pressed.x && y === this.pressed.y) return false
    this.selection = { from: this.pressed, to: { x, y } }
    return true
  }

  /**
   * The button was let go: a drag is copied, a press in place is a click, and
   * a second click soon after in the same cell of the turn selects the word
   * there (and copies it), what the first did undone.
   */
  release() {
    const { pressed, lastClick } = this
    this.pressed = undefined
    this.lastClick = undefined
    if (pressed === undefined) return
    const text = this.selectionText()
    if (text !== '') return this.copied(text)
    this.selection = undefined
    const isDouble =
      lastClick !== undefined && lastClick.x === pressed.x && lastClick.y === pressed.y && pressed.at - lastClick.at <= DOUBLE_CLICK_MS
    if (isDouble && pressed.y > this.headerRows && !this.isHelp) {
      if (lastClick.undo !== undefined) {
        // The rows the word is read off are those before the first click.
        lastClick.undo()
        this.draw()
      }
      return this.selectWord(pressed.x, pressed.y)
    }
    const undo = this.click(pressed.x, pressed.y)
    this.lastClick = { x: pressed.x, y: pressed.y, at: pressed.at, undo }
  }

  /** Selects the word in cell `x` of screen row `y` as last drawn, and copies it. */
  selectWord(x, y) {
    const row = this.plain[y - 1]
    if (row === undefined || row.isLayout) return
    // The row's cells, each with the character in it: a wide one in its first.
    const cells = []
    for (const ch of row.text) {
      cells.push(ch)
      for (let more = charWidth(ch); more > 1; more--) cells.push('')
    }
    const isSkipped = col => row.skips.some(([first, end]) => col >= first && col < end)
    const isWord = col => col >= 0 && col < cells.length && !isSkipped(col) && (cells[col] === '' || /[^\s()[\]{}<>"'`,;|│]/u.test(cells[col]))
    let first = x - 1
    if (!isWord(first)) return
    let last = first
    while (isWord(first - 1)) first--
    while (isWord(last + 1)) last++
    // A word ends before what closes a sentence.
    while (last > first && /[.:!?]/.test(cells[last])) last--
    this.selection = { from: { x: first + 1, y }, to: { x: last + 1, y } }
    const text = this.selectionText()
    if (text !== '') this.copied(text)
  }

  /** A press let go in place; returns how to undo what it did (opened or folded a call), if anything. */
  click(x, y) {
    if (y === 1) {
      const hit = this.hits.find(found => x >= found.from && x < found.to)
      if (hit !== undefined) this.key(hit.key)
      return undefined
    }
    if (this.isHelp) return this.help(false)
    if (y < this.headerRows) return this.key('e')
    if (y === this.headerRows) return undefined
    this.back = undefined
    const line = this.build()[this.scroll + y - this.headerRows - 1]
    if (line?.isPrompt === true) return this.key('e')
    if (line?.item === undefined) return undefined
    const was = { cursor: this.cursor, scroll: this.scroll, isFollowing: this.isFollowing }
    this.cursor = line.item
    if (line.call === undefined) return undefined
    const { id, isUnfolded } = line.call
    this.fold(undefined)
    return () => {
      this.folds.set(id, isUnfolded)
      this.rows = undefined
      this.cursor = was.cursor
      this.scroll = was.scroll
      this.isFollowing = was.isFollowing
    }
  }

  draw() {
    const width = this.columns
    const rows = this.build()
    const max = this.maxScroll
    if (this.isFollowing) this.scroll = this.endScroll
    this.scroll = Math.max(0, Math.min(max, this.scroll))
    const shown = rows.slice(this.scroll, this.scroll + this.windowRows)
    // A cursor the window left out of sight comes to the nearest item still in
    // it: the top one going down, the bottom one going up.
    if (!this.isHelp && !shown.some(line => line.item === this.cursor)) {
      const near = (this.scroll >= this.drawnScroll ? shown : shown.toReversed()).find(line => line.item !== undefined)
      if (near !== undefined) this.cursor = near.item
    }
    if (!this.isHelp) this.drawnScroll = this.scroll
    const frame = []

    // Row 1: the keys, each a press target.
    this.hits = []
    const isOff = { p: this.turn <= 0, n: this.turn >= this.count - 1 }
    let nav = ''
    let used = 1
    for (const item of NAV) {
      const label =
        item.key === 'e' && this.isExpanded ? 'collapse' : item.key === 'z' && this.isClean ? 'full' : item.key === 't' && this.isThinkingHidden ? 'show 💭' : item.label
      const cells = textWidth(item.key) + 1 + textWidth(label)
      if (used + cells + 2 > width) break
      // A cell either side is the key's too: the press target, lit under the mouse.
      const hit = { key: item.key, from: used, to: used + cells + 2, isOff: isOff[item.key] === true }
      this.hits.push(hit)
      const isOver = !hit.isOff && this.isMouseOn && this.pointer?.y === 1 && this.pointer.x >= hit.from && this.pointer.x < hit.to
      const bg = isOver ? S.hoverBg : S.headerBg
      const tone = hit.isOff ? S.dim : ''
      nav += `${ESC}[${sgr(bg, S.bold, S.cyan, tone)}m ${item.key}${RESET}${ESC}[${sgr(bg, tone)}m ${label} ${RESET}`
      used += cells + 2
    }
    frame.push(`${nav}${ESC}[${S.headerBg}m${ESC}[K${RESET}`)

    // The message is a press target too (it shows whole, or its start again).
    const titleBg = this.over() === 'title' ? S.hoverBg : S.headerBg

    // Then which message, and how it starts; when it was sent at the first row's end.
    const titleStamp = this.titleStamp()
    this.titleRows().forEach((title, at) => {
      const stamp = at === 0 && titleStamp !== '' ? `${ESC}[${width - titleStamp.length}G${ESC}[${sgr(titleBg, S.stamp)}m${titleStamp}` : ''
      frame.push(`${ESC}[${sgr(titleBg, S.bold)}m ${truncate(title, width - 2 - stampRoom(titleStamp))}${ESC}[K${RESET}${stamp}${RESET}`)
    })

    // The rule, with where the window is: in the tool color, to be read among the dashes.
    // How many rows there are above and below the window, or that it is at an end.
    const below = rows.length - this.scroll - shown.length
    // A turn the window holds whole shows neither: the blank rows past its end are all there is to scroll to.
    const isWhole = rows.length <= this.windowRows
    const range = isWhole ? '' : ` ${this.scroll === 0 ? 'top' : `↑ ${this.scroll}`} · ${below <= 0 ? 'end' : `↓ ${below}`} `
    // The scroll bar: the window's share of the rows, at its place among them.
    const thumb = Math.max(1, Math.round((this.windowRows * this.windowRows) / Math.max(1, rows.length + this.tailRows)))
    const thumbAt = max === 0 ? 0 : Math.round((this.scroll / max) * (this.windowRows - thumb))
    const bar = at =>
      isWhole ? '' : `${ESC}[${width}G${RESET}${at >= thumbAt && at < thumbAt + thumb ? `${ESC}[${S.cyan}m┃` : `${ESC}[${sgr(S.gray, S.dim)}m│`}${RESET}`
    const live = this.notice !== '' ? this.notice : this.isFollowing ? ' following ' : ''
    // Which of the items the turn shows (hidden ones not counted) the cursor is on, of how many.
    const items = this.isHelp ? [] : this.items()
    let blocks = items.length === 0 ? '' : ` ▌ ${items.indexOf(this.cursor) + 1}/${items.length} `
    if (textWidth(blocks) + range.length + live.length + 2 > width) blocks = ''
    // And the day the window's top row was written on, when that is not today.
    const top = this.isHelp ? undefined : (shown.find(line => line.time !== undefined) ?? rows.slice(0, this.scroll).findLast(line => line.time !== undefined))
    const topTime = this.isHelp ? undefined : (top?.time ?? this.entries()[0]?.time)
    let day = dayOf(topTime) === undefined || dayOf(topTime) === dayOf(Date.now()) ? '' : ` ${dayText(topTime)} `
    if (textWidth(day) + 2 + textWidth(blocks) + range.length + live.length + 2 > width) day = ''
    const lead = day === '' ? '' : `──${ESC}[${S.tool}m${day}${ESC}[${S.gray}m`
    const rule = '─'.repeat(Math.max(0, width - (day === '' ? 0 : textWidth(day) + 2) - textWidth(blocks) - range.length - live.length - 2))
    frame.push(`${ESC}[${S.gray}m${lead}${rule}${ESC}[${S.tool}m${live}${ESC}[${S.cyan}m${blocks}${ESC}[${S.tool}m${range}${ESC}[${S.gray}m──${RESET}`)

    const bodyAt = frame.length
    for (let at = 0; at < this.windowRows; at++) {
      const line = shown[at]
      if (this.isHelp) frame.push(`${paint(line, width - BAR)}${bar(at)}`)
      else {
        // The expanded message's ground runs under the gutter too.
        const ground = line?.isPrompt === true ? `${ESC}[${line.bg}m` : ''
        frame.push(`${RESET}${line?.item === this.cursor ? `${ESC}[${S.cyan}m▌ ` : `${ground}  `}${paint(line, width - GUTTER - BAR)}${bar(at)}`)
      }
    }

    // A selection leaves out the cursor's cells and what else is the layout's.
    this.plain = frame.map((drawn, at) => {
      const line = at < bodyAt ? undefined : shown[at - bodyAt]
      const left = at >= bodyAt && !this.isHelp ? GUTTER : 0
      const skips = left === 0 ? [] : [[0, left]]
      let col = left
      for (const seg of line?.segs ?? []) {
        const cells = textWidth(seg.t)
        if (seg.skip === true) skips.push([col, col + cells])
        col += cells
      }
      // A row of the layout's alone (a time, a code block's language) is no row of the text; a blank one is.
      const isLayout = line !== undefined && line.segs.every(seg => seg.skip === true) && line.segs.some(seg => seg.t.trim() !== '')
      return { text: plainOf(drawn), skips, glue: line?.glue, isLayout }
    })
    let text = `${ESC}[?2026h`
    frame.forEach((line, at) => {
      text += `${ESC}[${at + 1};1H${line}`
    })
    // The selection, drawn over its rows in reverse.
    this.plain.forEach((row, at) => {
      const span = this.span(at + 1)
      if (span === undefined) return
      // Only what will be copied is lit.
      for (const run of cellRuns(row.text, span[0], span[1], row.skips)) {
        text += `${ESC}[${at + 1};${run.start + 1}H${ESC}[${S.inverse}m${run.text}${RESET}`
      }
    })
    this.out.write(`${text}${ESC}[?2026l`)
    this.hovered = this.over()
  }
}

/** One row as terminal text, cleared (or filled with its tint) to the edge. */
function paint(line, width) {
  if (line === undefined) return `${RESET}${ESC}[K`
  let text = ''
  let used = 0
  for (const seg of line.segs) {
    const style = sgr(line.bg, seg.s)
    text += style === '' ? `${RESET}${seg.t}` : `${RESET}${ESC}[${style}m${seg.t}`
    used += textWidth(seg.t)
  }
  if (line.bg !== undefined) return `${text}${RESET}${ESC}[${line.bg}m${' '.repeat(Math.max(0, width - used))}${RESET}`
  return `${text}${RESET}${ESC}[K`
}

// ───────────────────────────── input ─────────────────────────────

// Presses, and every move of the mouse: the header lights what it is over.
const MOUSE_ON = `${ESC}[?1000h${ESC}[?1003h${ESC}[?1006h`
const MOUSE_OFF = `${ESC}[?1006l${ESC}[?1003l${ESC}[?1000l`

const SEQUENCES = {
  '[A': 'up',
  '[B': 'down',
  '[C': 'right',
  '[D': 'left',
  OA: 'up',
  OB: 'down',
  OC: 'right',
  OD: 'left',
  '[H': 'home',
  '[F': 'end',
  OH: 'home',
  OF: 'end',
  '[1~': 'home',
  '[4~': 'end',
  '[7~': 'home',
  '[8~': 'end',
  '[5~': 'pageup',
  '[6~': 'pagedown',
  '[Z': 'shift+tab',
}

/** Splits a chunk of terminal input into key names and mouse events. */
function* parseInput(chunk) {
  let at = 0
  while (at < chunk.length) {
    const rest = chunk.slice(at)
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest)
    if (mouse !== null) {
      yield { mouse: { button: Number(mouse[1]), x: Number(mouse[2]), y: Number(mouse[3]), isDown: mouse[4] === 'M' } }
      at += mouse[0].length
      continue
    }
    // The terminal's answer to the query of its ground (OSC 11): light or dark.
    const ground = /^\x1b\]11;rgba?:([0-9a-fA-F]+)\/([0-9a-fA-F]+)\/([0-9a-fA-F]+)[^\x07\x1b]*(?:\x07|\x1b\\)/.exec(rest)
    if (ground !== null) {
      const [r, g, b] = ground.slice(1, 4).map(hex => parseInt(hex, 16) / (16 ** hex.length - 1))
      yield { ground: 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5 ? 'light' : 'dark' }
      at += ground[0].length
      continue
    }
    if (rest.startsWith(`${ESC}]`)) {
      // Any other OSC answer is taken whole, so none of it reads as keys.
      const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/.exec(rest)
      at += osc[0].length
      continue
    }
    if (rest[0] === ESC) {
      // Any control sequence is taken whole, known or not; a bare Esc is the key.
      const sequence = /^\x1b(\[[0-9;<=>?]*[ -/]*[@-~]|O[A-Za-z])/.exec(rest)
      if (sequence !== null) {
        const name = SEQUENCES[sequence[1]]
        if (name !== undefined) yield { key: name }
        at += sequence[0].length
        continue
      }
      if (rest.length === 1) yield { key: 'escape' }
      at += rest.length === 1 || rest[1] === ESC ? 1 : 2
      continue
    }
    const ch = [...rest][0]
    at += ch.length
    if (ch === '\r' || ch === '\n') yield { key: 'enter' }
    else if (ch === '\t') yield { key: 'tab' }
    else if (ch === ' ') yield { key: 'space' }
    else if (ch === '\x03') yield { key: 'ctrl+c' }
    else if (ch === '\x04') yield { key: 'ctrl+d' }
    else if (ch === '\x0c') yield { key: 'ctrl+l' }
    else yield { key: ch }
  }
}

// ───────────────────────────── main ─────────────────────────────

function parseArgs(argv) {
  const args = {}
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === '--session') args.session = argv[++at]
    else if (argv[at] === '--snapshot') args.snapshot = argv[++at]
    else if (argv[at] === '--live') args.live = argv[++at]
    else if (argv[at] === '--stream') args.stream = argv[++at]
    else if (argv[at] === '--clean') args.isClean = true
    else if (argv[at] === '--full') args.isClean = false
    else if (argv[at] === '--cwd') args.cwd = argv[++at]
    else if (argv[at] === '--config') args.config = argv[++at]
    else if (argv[at] === '--tz') args.tz = argv[++at]
    else if (argv[at] === '--claude-colors') args.isClaudeColors = true
    else if (argv[at] === '--own-colors') args.isClaudeColors = false
    else if (argv[at] === '--help' || argv[at] === '-h') args.isHelp = true
    else if (argv[at] === '--version') args.isVersion = true
    else args.file = argv[at]
  }
  return args
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  // A pane started without the user's shell lacks its TZ: times follow the session's.
  if (args.tz) process.env.TZ = args.tz
  if (args.isVersion) {
    process.stdout.write(`ccpopout ${VERSION}\n`)
    process.exit(0)
  }
  if (args.isHelp || (args.file === undefined && args.session === undefined)) {
    process.stderr.write(
      'usage: popout.mjs <transcript.jsonl> | --session <id> [--cwd <dir>] [--snapshot <messages.json>] [--live <messages.json>] [--stream <texts.json>] [--clean|--full]\n',
    )
    process.exit(args.isHelp ? 0 : 2)
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write('popout: needs a terminal\n')
    process.exit(2)
  }
  // The session's config directory, named by the opener: a pane started by a
  // multiplexer (Herdr Desktop's core, a tmux server) has that program's
  // environment, not the session's, and may lack its CLAUDE_CONFIG_DIR.
  if (args.config !== undefined && args.config !== '') process.env.CLAUDE_CONFIG_DIR = args.config

  theme.setting = readTheme()
  // Claude Code's colors or ccpopout's own: the one last chosen with `s`, while
  // the setting is still the one it was chosen under; else the setting's.
  const colorsSetting = args.isClaudeColors !== false
  const state = readState()
  const isChosen = typeof state.isClaudeColors === 'boolean'
  prose.isClaude = isChosen && state.claudeColorsSetting === colorsSetting ? state.isClaudeColors : colorsSetting
  // A setting changed since is the newer choice: the one made with `s` goes.
  if (isChosen && state.claudeColorsSetting !== colorsSetting) writeState({ isClaudeColors: undefined, claudeColorsSetting: undefined })

  const transcript = new Transcript(transcriptResolver(args), args.live, args.stream)
  const view = new View(transcript, process.stdout)
  // The views last chosen; on a first run, the one asked for (clean when none was).
  view.isClean = typeof state.isClean === 'boolean' ? state.isClean : args.isClean !== false
  view.isThinkingHidden = state.isThinkingHidden === true
  view.onViews = writeState
  view.claudeColorsSetting = colorsSetting
  transcript.poll()
  if (args.snapshot !== undefined) {
    // Read once and removed: the conversation is not left lying in a file.
    try {
      const messages = JSON.parse(fs.readFileSync(args.snapshot, 'utf8'))
      if (transcript.prompts.length === 0 && Array.isArray(messages)) transcript.seed(messages)
    } catch {}
    fs.rmSync(args.snapshot, { force: true })
  }
  view.changed()

  let isClosed = false
  const close = code => {
    if (isClosed) return
    isClosed = true
    // What the session had not written is not left lying in a file.
    if (args.live !== undefined) fs.rmSync(args.live, { force: true })
    process.stdout.write(`${MOUSE_OFF}${RESET}${ESC}[?25h${ESC}[?1049l`)
    try {
      process.stdin.setRawMode(false)
    } catch {}
    process.exit(code)
  }

  // Code is drawn in the colors of Claude Code's theme; for `auto`, the
  // terminal's ground says which. Both are asked again now and then: the
  // theme can change while the pane is open, and the system's appearance too.
  const askTheme = () => {
    const setting = readTheme()
    if (setting !== theme.setting) {
      theme.setting = setting
      view.rows = undefined
      view.draw()
    }
    if (setting === 'auto') process.stdout.write(`${ESC}]11;?\x07`)
  }
  process.stdout.write(`${ESC}[?1049h${ESC}[?25l${ESC}[2J${MOUSE_ON}`)
  askTheme()
  setInterval(askTheme, THEME_MS)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')

  process.stdin.on('data', chunk => {
    let isDirty = false
    for (const event of parseInput(chunk)) {
      if (event.ground !== undefined) {
        if (event.ground !== theme.ground) {
          theme.ground = event.ground
          view.rows = undefined
          isDirty = true
        }
        continue
      }
      if (event.mouse !== undefined && (event.mouse.button & 32) !== 0) {
        // A move: drawn only when it changes what the mouse is over, or selects.
        const isOver = view.point(event.mouse.x, event.mouse.y)
        if (view.drag(event.mouse.x, event.mouse.y, (event.mouse.button & 3) === 0) || isOver) isDirty = true
        continue
      }
      isDirty = true
      if (event.mouse !== undefined) {
        const { button, x, y, isDown } = event.mouse
        view.point(x, y)
        if (button === 0 && isDown) view.press(x, y)
        else if (button === 0) view.release()
        else {
          // The rows move under a selection: it is let go.
          view.selection = undefined
          view.pressed = undefined
          // As `k` and `j`: at the turn's top the cursor goes item by item first.
          if (button === 64) view.rowKey(-WHEEL_ROWS)
          else if (button === 65) view.rowKey(WHEEL_ROWS)
        }
      } else if (event.key === 'ctrl+c' || event.key === 'ctrl+d') {
        return close(0)
      } else if ((event.key === 'q' || event.key === 'escape') && !view.isHelp) {
        return close(0)
      } else if (event.key === 'ctrl+l') {
        process.stdout.write(`${ESC}[2J`)
      } else {
        view.selection = undefined
        view.key(event.key)
      }
    }
    if (isDirty) view.draw()
  })
  process.stdout.on('resize', () => {
    // The rows wrap anew: the cursor's item stays on the row of the screen it was on.
    view.anchored(() => {}, view.drawnScroll)
    view.back = undefined
    view.selection = undefined
    process.stdout.write(`${ESC}[2J`)
    view.draw()
  })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => close(0))
  process.on('uncaughtException', error => {
    process.stdout.write(`${MOUSE_OFF}${RESET}${ESC}[?25h${ESC}[?1049l`)
    console.error(error)
    process.exit(1)
  })

  setInterval(() => {
    const isChanged = transcript.poll()
    if (isChanged) {
      view.changed()
      view.selection = undefined
    }
    if (isChanged || view.expire()) view.draw()
  }, POLL_MS)

  view.draw()
}

main()
