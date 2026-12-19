/**
 * Formatting helpers between Markdown produced by the model and what Telegram accepts:
 * message splitting (4096-char limit) and Markdown → Telegram HTML.
 */

export const TELEGRAM_LIMIT = 4000

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function emphasize(s: string): string {
  let out = s
  out = out.replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, "<b><i>$1</i></b>")
  out = out.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<b>$1</b>")
  out = out.replace(/(?<![\w])__(?=\S)([\s\S]*?\S)__(?![\w])/g, "<b>$1</b>")
  out = out.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<s>$1</s>")
  out = out.replace(/\|\|(?=\S)([\s\S]*?\S)\|\|/g, "<tg-spoiler>$1</tg-spoiler>")
  out = out.replace(/(?<![\w*])\*(?![\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, "<i>$1</i>")
  out = out.replace(/(?<![\w])_(?![\s_])([^_\n]*?[^\s_])_(?![\w])/g, "<i>$1</i>")
  return out
}

const LINK_RE = /\[([^\]\n]+)\]\(([^()\s]+)\)/g

function inline(raw: string, tokens: string[]): string {
  let s = emphasize(escapeHtml(raw))
  s = s.replace(LINK_RE, (match, label: string, url: string) => {
    // `url` is already HTML-escaped for `&`; make sure quotes cannot break the attribute.
    const safeUrl = url.replace(/"/g, "&quot;")
    if (!/^(https?:\/\/|tg:\/\/|mailto:)/i.test(safeUrl)) return match
    const index = tokens.push(`<a href="${safeUrl}">${emphasize(label)}</a>`) - 1
    return `\u0000${index}\u0001`
  })
  return s
}

const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const HEADING_RE = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/
const QUOTE_RE = /^ {0,3}>\s?(.*)$/
const UL_RE = /^(\s*)[-*+]\s+(.*)$/
const OL_RE = /^(\s*)(\d+)[.)]\s+(.*)$/

function renderListText(content: string): string {
  return content
    .replace(/^\[ \]\s+/, "☐ ")
    .replace(/^\[[xX]\]\s+/, "☑ ")
}

/**
 * Converts common Markdown to the subset of HTML Telegram supports.
 * All raw HTML in the input is escaped, so model output can never inject tags.
 */
export function markdownToTelegramHtml(markdown: string): string {
  const tokens: string[] = []
  let text = markdown.replace(/\r\n?/g, "\n")

  // 1. Fenced code blocks become placeholders so their contents stay untouched.
  text = text.replace(
    /^[ \t]*```([^\n`]*)\n([\s\S]*?)^[ \t]*```[ \t]*$/gm,
    (_match, _lang: string, code: string) => {
      const clean = code.endsWith("\n") ? code.slice(0, -1) : code
      return `\n\u0000${tokens.push(`<pre>${escapeHtml(clean)}</pre>`) - 1}\u0001\n`
    },
  )
  // Single-line ```code``` fences.
  text = text.replace(/```([^`\n]+)```/g, (_match, code: string) => {
    return `\u0000${tokens.push(`<pre>${escapeHtml(code)}</pre>`) - 1}\u0001`
  })
  // 2. Inline code.
  text = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    return `\u0000${tokens.push(`<code>${escapeHtml(code)}</code>`) - 1}\u0001`
  })

  // 3. Block-level constructs, line by line.
  const lines = text.split("\n")
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ""
    if (QUOTE_RE.test(line)) {
      const quoted: string[] = []
      while (i < lines.length) {
        const current = lines[i] ?? ""
        const match = QUOTE_RE.exec(current)
        if (!match) break
        quoted.push(inline(match[1] ?? "", tokens))
        i += 1
      }
      out.push(`<blockquote>${quoted.join("\n")}</blockquote>`)
      continue
    }
    i += 1
    if (HR_RE.test(line)) {
      out.push("──────────")
      continue
    }
    const heading = HEADING_RE.exec(line)
    if (heading) {
      out.push(`<b>${inline(heading[1] ?? "", tokens)}</b>`)
      continue
    }
    const unordered = UL_RE.exec(line)
    if (unordered) {
      const indent = "  ".repeat(Math.min(3, Math.floor((unordered[1] ?? "").length / 2)))
      out.push(`${indent}• ${inline(renderListText(unordered[2] ?? ""), tokens)}`)
      continue
    }
    const ordered = OL_RE.exec(line)
    if (ordered) {
      const indent = "  ".repeat(Math.min(3, Math.floor((ordered[1] ?? "").length / 2)))
      out.push(`${indent}${ordered[2] ?? "1"}. ${inline(ordered[3] ?? "", tokens)}`)
      continue
    }
    out.push(inline(line, tokens))
  }

  // 4. Restore placeholders (possibly nested, e.g. a link containing inline code).
  let html = out.join("\n")
  for (let pass = 0; pass <= tokens.length + 1; pass += 1) {
    if (!html.includes("\u0000")) break
    html = html.replace(/\u0000(\d+)\u0001/g, (_match, index: string) => tokens[Number(index)] ?? "")
  }
  return html
}

/** Splits plain text into chunks of at most `limit` characters, preferring line/word boundaries. */
export function splitText(text: string, limit: number = TELEGRAM_LIMIT): string[] {
  if (!text) return []
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = window.lastIndexOf("\n\n")
    if (cut < limit * 0.4) cut = window.lastIndexOf("\n")
    if (cut < limit * 0.4) cut = window.lastIndexOf(" ")
    if (cut <= 0) cut = limit
    // Prefer cutting right after the separator when it is a newline/space boundary.
    const piece = rest.slice(0, cut).replace(/\s+$/, "")
    chunks.push(piece || rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\s+/, "")
    if (!rest) break
  }
  if (rest) chunks.push(rest)
  return chunks
}

interface TagToken {
  raw: string
  name: string
  closing: boolean
}

const HTML_TOKEN_RE = /<\/?[a-zA-Z][^>]*>|&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);|[\s\S]/g
const TAG_NAME_RE = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/

function isWhitespaceToken(token: string): boolean {
  return token.length === 1 && /\s/.test(token)
}

/**
 * Splits an HTML fragment into Telegram-sized chunks while keeping every chunk valid HTML:
 * open tags are closed at the end of a chunk and reopened at the start of the next one.
 */
export function splitHtml(html: string, limit: number = TELEGRAM_LIMIT): string[] {
  const tokens = html.match(HTML_TOKEN_RE) ?? []
  if (tokens.length === 0) return []
  if (html.length <= limit) return [html]

  const chunks: string[] = []
  let start = 0
  let carry: TagToken[] = []

  const closingFor = (stack: TagToken[]): string =>
    stack
      .map((tag) => `</${tag.name}>`)
      .reverse()
      .join("")
  const openingFor = (stack: TagToken[]): string => stack.map((tag) => tag.raw).join("")

  while (start < tokens.length) {
    // Skip leading whitespace tokens carried over from the previous split.
    if (start > 0) {
      while (start < tokens.length && (tokens[start] === "\n" || tokens[start] === " ")) {
        if (tokens[start] === "\n" && start + 1 < tokens.length && tokens[start + 1] === "\n") {
          start += 2
        } else {
          start += 1
        }
      }
      if (start >= tokens.length) break
    }

    const prefix = openingFor(carry)
    let stack: TagToken[] = [...carry]
    let length = prefix.length
    let end = start
    let lastNewline = -1
    let lastSpace = -1
    let overflow = false

    while (end < tokens.length) {
      const token = tokens[end] ?? ""
      const tagMatch = TAG_NAME_RE.exec(token)
      const tag: TagToken | null = tagMatch
        ? { raw: token, name: tagMatch[1] ?? "", closing: token.startsWith("</") }
        : null

      let nextStack = stack
      if (tag) {
        if (tag.closing) {
          for (let s = stack.length - 1; s >= 0; s -= 1) {
            if (stack[s]?.name === tag.name) {
              nextStack = [...stack.slice(0, s), ...stack.slice(s + 1)]
              break
            }
          }
        } else {
          nextStack = [...stack, tag]
        }
      }

      const nextLength = length + token.length
      const reserve = closingFor(nextStack).length
      if (end > start && nextLength + reserve > limit) {
        overflow = true
        break
      }
      length = nextLength
      stack = nextStack
      end += 1
      if (token === "\n") lastNewline = end
      else if (isWhitespaceToken(token)) lastSpace = end
    }

    if (!overflow && end >= tokens.length) {
      chunks.push(prefix + tokens.slice(start).join("") + closingFor(stack))
      break
    }

    // Choose the best break point that fits inside the current window.
    const minBreak = start + Math.max(1, Math.floor((end - start) / 3))
    let cut = end
    if (lastNewline >= minBreak) cut = lastNewline
    else if (lastSpace >= minBreak) cut = lastSpace
    if (cut <= start) cut = Math.min(start + 1, tokens.length)

    // Recompute the tag stack at the cut point.
    const cutStack: TagToken[] = [...carry]
    for (let t = start; t < cut; t += 1) {
      const token = tokens[t] ?? ""
      const tagMatch = TAG_NAME_RE.exec(token)
      if (!tagMatch) continue
      const name = tagMatch[1] ?? ""
      if (token.startsWith("</")) {
        for (let s = cutStack.length - 1; s >= 0; s -= 1) {
          if (cutStack[s]?.name === name) {
            cutStack.splice(s, 1)
            break
          }
        }
      } else {
        cutStack.push({ raw: token, name, closing: false })
      }
    }

    let body = tokens.slice(start, cut).join("")
    if (cut === end && lastNewline >= minBreak) body = body.replace(/\n+$/, "")
    if (lastSpace >= minBreak && cut === lastSpace) body = body.replace(/ +$/, "")
    chunks.push(prefix + body + closingFor(cutStack))
    carry = cutStack
    start = cut
  }

  return chunks
}

/** Splits a final answer into ready-to-send Telegram chunks, as HTML or plain text. */
export function splitFinalAnswer(text: string, markdown: boolean, limit: number = TELEGRAM_LIMIT): string[] {
  if (!text) return []
  if (markdown) return splitHtml(markdownToTelegramHtml(text), limit)
  return splitText(text, limit)
}

export function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

/** Strips the Telegram HTML tags we generate and decodes entities back to plain text. */
export function htmlToPlainText(html: string): string {
  return decodeEntities(html.replace(/<\/?[a-zA-Z][^>]*>/g, ""))
}

/**
 * Returns true when every opening tag is closed in the right order.
 * Used to decide up front whether our generated HTML is safe to send with parse_mode=HTML.
 */
export function isBalancedHtml(html: string): boolean {
  const stack: string[] = []
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>/g
  for (const match of html.matchAll(tagRe)) {
    const closing = match[1] === "/"
    const name = (match[2] ?? "").toLowerCase()
    if (!closing) {
      stack.push(name)
    } else {
      const top = stack.pop()
      if (top !== name) return false
    }
  }
  return stack.length === 0
}

/**
 * Builds the text of the live preview message (plain text, no parse mode).
 * Keeps the newest streamed characters and appends an optional activity hint.
 */
export function composePreview(text: string, hint: string | undefined, limit: number = 3900): string {
  const safeLimit = Math.max(20, limit)
  let safeHint = (hint ?? "").trim()
  const maxHintLength = Math.max(0, safeLimit - 20)
  if (safeHint.length > maxHintLength) {
    safeHint = maxHintLength > 1 ? `${safeHint.slice(0, maxHintLength - 1)}…` : ""
  }
  const suffix = safeHint ? `\n\n${safeHint}` : ""
  const budget = Math.max(1, safeLimit - suffix.length)
  let body = text.trim()
  if (body.length > budget) body = `…${body.slice(body.length - budget + 1)}`
  const result = (body + suffix).trim()
  return result || "⏳ جارٍ التفكير…"
}
