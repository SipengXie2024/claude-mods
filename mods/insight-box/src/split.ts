/**
 * Finds the "★ 思路" block in a reply's markdown.
 *
 * The block opens on a line holding only the star and its title, with or
 * without the rule and backticks an older output style asked the model to
 * write (`★ 思路 ───`). It closes on a line holding only a rule of box
 * characters, or a lone star; while a reply is still streaming it may have no
 * close yet, and then runs to the end of the text.
 *
 * Lines inside a fenced code block are code, never markers, so a reply can show
 * the format in an example and a block body can hold a snippet with a rule in it.
 *
 * A reply carries one such block, at its end (the Plain output style asks for
 * exactly that), so only the first block is found; any later one stays in
 * `after` as written.
 */

export type Split = {
  /** Markdown before the block. */
  before: string
  /** The block's title, the words after the star. */
  title: string
  /** The block's body, markdown, without its open and close lines. */
  body: string
  /** Markdown after the block. */
  after: string
}

const OPEN = /^[ \t]*`?★[ \t]*([^\s─`][^─`]*?)[ \t─]*`?[ \t]*$/
const CLOSE = /^[ \t]*`?(?:─{3,}|★)`?[ \t]*$/

// A fence is three or more backticks or tildes; a backtick fence's info string
// holds no backtick. Any indent is accepted, as fences inside list items are
// indented past the three spaces CommonMark allows at top level.
const FENCE = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})(.*)$/

/** Marks each line that opens, closes, or sits inside a fenced code block. */
function codeLines(lines: string[]): boolean[] {
  let fence: string | undefined
  return lines.map(l => {
    const m = FENCE.exec(l)
    if (fence === undefined) {
      if (m) fence = m[1]!
      return m !== null
    }
    // A fence closes on a run of its own character at least as long as the
    // opening one, with nothing after it.
    if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length && m[2]!.trim() === '') fence = undefined
    return true
  })
}

export function splitInsight(text: string): Split | undefined {
  const lines = text.split('\n')
  const code = codeLines(lines)
  const open = lines.findIndex((l, i) => !code[i] && OPEN.test(l))
  if (open < 0) return undefined
  let close = lines.findIndex((l, i) => i > open && !code[i] && CLOSE.test(l))
  if (close < 0) close = lines.length
  const title = OPEN.exec(lines[open]!)![1]!.trim()
  return {
    before: lines.slice(0, open).join('\n').replace(/\s+$/, ''),
    title,
    // Model-written bullets may carry the indent of the list they followed.
    body: dedent(lines.slice(open + 1, close)).join('\n').trim(),
    after: lines.slice(close + 1).join('\n').replace(/^\s+/, ''),
  }
}

function dedent(lines: string[]): string[] {
  const indents = lines.filter(l => l.trim()).map(l => /^[ \t]*/.exec(l)![0].length)
  const cut = indents.length ? Math.min(...indents) : 0
  return lines.map(l => l.slice(cut))
}
