import assert from "node:assert/strict"
import test from "node:test"
import {
  composePreview,
  escapeHtml,
  htmlToPlainText,
  isBalancedHtml,
  markdownToTelegramHtml,
  splitFinalAnswer,
  splitHtml,
  splitText,
} from "../src/format.ts"

test("escapeHtml escapes markup characters", () => {
  assert.equal(escapeHtml(`<b>a & "b" 'c'</b>`), `&lt;b&gt;a &amp; "b" 'c'&lt;/b&gt;`)
})

test("markdownToTelegramHtml converts headings, bold, italic and strikethrough", () => {
  const html = markdownToTelegramHtml(
    ["# العنوان", "**عريض** و *مائل* و ~~محذوف~~ و ||مخفي||", "__عريض__ و _مائل_"].join("\n"),
  )
  assert.equal(
    html,
    ["<b>العنوان</b>", "<b>عريض</b> و <i>مائل</i> و <s>محذوف</s> و <tg-spoiler>مخفي</tg-spoiler>", "<b>عريض</b> و <i>مائل</i>"].join(
      "\n",
    ),
  )
})

test("markdownToTelegramHtml keeps code blocks and inline code verbatim", () => {
  const input = [
    "شغّل `npm run **test**` أولًا.",
    "```ts",
    "const x = a < b && c > d // **not bold**",
    "console.log(x)",
    "```",
    "بعد الكود",
  ].join("\n")
  const html = markdownToTelegramHtml(input)
  assert.match(html, /<code>npm run \*\*test\*\*<\/code>/)
  assert.ok(
    html.includes(
      "<pre>const x = a &lt; b &amp;&amp; c &gt; d // **not bold**\nconsole.log(x)</pre>",
    ),
  )
  assert.ok(!html.includes("**not bold**</b>"))
  assert.ok(isBalancedHtml(html))
})

test("markdownToTelegramHtml renders links, lists, quotes and separators", () => {
  const input = [
    "- [ ] مهمة",
    "- [x] منجزة",
    "- عنصر **آخر**",
    "1. الأول",
    "2) الثاني",
    "> اقتباس فيه [رابط](https://example.com/a?b=1&c=2)",
    "---",
  ].join("\n")
  const html = markdownToTelegramHtml(input)
  const lines = html.split("\n")
  assert.equal(lines[0], "• ☐ مهمة")
  assert.equal(lines[1], "• ☑ منجزة")
  assert.equal(lines[2], "• عنصر <b>آخر</b>")
  assert.equal(lines[3], "1. الأول")
  assert.equal(lines[4], "2. الثاني")
  assert.equal(
    lines[5],
    `<blockquote>اقتباس فيه <a href="https://example.com/a?b=1&amp;c=2">رابط</a></blockquote>`,
  )
  assert.equal(lines[6], "──────────")
  assert.ok(isBalancedHtml(html))
})

test("markdownToTelegramHtml escapes raw HTML and rejects unsafe links", () => {
  const html = markdownToTelegramHtml(
    `<script>alert("x")</script> [اضغط](javascript:alert(1)) [موقع](https://example.org)`,
  )
  assert.ok(!html.includes("<script>"))
  assert.ok(html.includes("&lt;script&gt;alert(\"x\")&lt;/script&gt;"))
  assert.ok(!html.includes("<a href=\"javascript"))
  assert.ok(html.includes(`<a href="https://example.org">موقع</a>`))
  assert.ok(isBalancedHtml(html))
})

test("markdownToTelegramHtml handles Arabic text, underscores in identifiers and prices", () => {
  const html = markdownToTelegramHtml("استخدم snake_case_var ولا تستبدله، السعر 5 * 3 = 15 و 2*2=4.")
  assert.equal(html, "استخدم snake_case_var ولا تستبدله، السعر 5 * 3 = 15 و 2*2=4.")
})

test("htmlToPlainText strips generated tags and decodes entities", () => {
  const html = `<b>عنوان</b>\n<pre>a &lt; b &amp;&amp; c</pre>\n<a href="https://x.y">رابط</a>`
  assert.equal(htmlToPlainText(html), "عنوان\na < b && c\nرابط")
})

test("splitText splits long text into bounded, lossless chunks", () => {
  const words = Array.from({ length: 400 }, (_, i) => `كلمة${i}`)
  const text = words.join(" ")
  const chunks = splitText(text, 300)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0)
    assert.ok(chunk.length <= 300, `chunk too long: ${chunk.length}`)
  }
  assert.equal(chunks.join(" ").replace(/\s+/g, " ").trim(), text)
})

test("splitText handles text without whitespace and short text", () => {
  assert.deepEqual(splitText("مرحبًا", 100), ["مرحبًا"])
  assert.deepEqual(splitText("", 100), [])
  const chunks = splitText("ا".repeat(750), 300)
  assert.deepEqual(chunks.map((c) => c.length), [300, 300, 150])
  assert.equal(chunks.join(""), "ا".repeat(750))
})

test("splitHtml keeps every chunk within the limit and valid", () => {
  const paragraph = "**نص عريض** مع `كود` و[رابط](https://example.com) ".repeat(160)
  const html = markdownToTelegramHtml(`${paragraph}\n\n> اقتباس طويل ${"كلمات ".repeat(80)}`)
  const chunks = splitHtml(html, 500)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0)
    assert.ok(chunk.length <= 500, `chunk too long: ${chunk.length}`)
    assert.ok(isBalancedHtml(chunk), `unbalanced chunk: ${chunk.slice(0, 80)}…${chunk.slice(-80)}`)
  }
  const normalized = (s: string): string => htmlToPlainText(s).replace(/\s+/g, "")
  assert.equal(normalized(chunks.join("")), normalized(html))
})

test("splitHtml reopens nested formatting across boundaries", () => {
  const html = `<blockquote><b>${"أ".repeat(120)}</b></blockquote>`
  const chunks = splitHtml(html, 70)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 70, `chunk too long: ${chunk.length}`)
    assert.ok(isBalancedHtml(chunk))
  }
  const plain = chunks.map(htmlToPlainText).join("")
  assert.equal(plain.replace(/\s+/g, ""), "أ".repeat(120))
})

test("splitHtml handles many separate tags over the limit", () => {
  const html = Array.from({ length: 300 }, (_, i) => `<code>كود_${i}</code>`).join(" ")
  const chunks = splitHtml(html, 400)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 400)
    assert.ok(isBalancedHtml(chunk))
  }
  assert.equal(
    chunks.map(htmlToPlainText).join(" ").replace(/\s+/g, " "),
    htmlToPlainText(html).replace(/\s+/g, " "),
  )
})

test("splitFinalAnswer switches between markdown HTML and plain text", () => {
  const md = "**مرحبا** بالعالم"
  assert.deepEqual(splitFinalAnswer(md, true), ["<b>مرحبا</b> بالعالم"])
  assert.deepEqual(splitFinalAnswer(md, false), [md])
})

test("composePreview keeps tail, appends hint and respects the limit", () => {
  assert.equal(composePreview("   ", undefined), "⏳ جارٍ التفكير…")
  assert.equal(composePreview("مرحبا", "⏳ جارٍ التفكير…"), "مرحبا\n\n⏳ جارٍ التفكير…")
  const long = "ا".repeat(500) + "النهاية"
  const preview = composePreview(long, "🔧 تنفيذ", 100)
  assert.ok(preview.length <= 100, `preview length ${preview.length}`)
  assert.ok(preview.endsWith("النهاية\n\n🔧 تنفيذ"))
  assert.ok(preview.startsWith("…"))
})
