#!/usr/bin/env node
// Checks plugins/wingman/server/math.js, the marked extension that gives the formulas of a reply to KaTeX (#257):
// - `$...$` is an inline formula and `$$...$$` is a display formula, also in a list item and in the middle of a line;
//   a `$$...$$` formula on its own lines is a block where a block starts, such as after an empty line, and ends no
//   paragraph;
//   an inline formula can have a line break, and no formula has an empty line or a backquote with no backslash;
// - KaTeX gets the TeX source as the agent wrote it: marked changes no `_`, `*`, `\\` or `&` in it, and a line of a
//   display formula that starts with `+` or `-` starts no list;
// - money is not a formula: `$5 and $10`, `\$`. Shell text is the job of the agent, which puts it in code: outside
//   code, `$HOME/$USER` is a formula, and the test records that limit;
// - a formula with `*` in bold or italic text stays one formula, and the text around a formula keeps the bold and
//   italic that marked gives it: generated texts are compared with marked without the extension;
// - a formula that is too long, that defines a macro, or that makes KaTeX throw shows as its source: it cannot
//   lose the reply or hold the page for seconds, and a size above zero in a formula has a limit;
// - code keeps its dollar signs: a code span and a fenced block;
// - a `$` with no partner stays text;
// - with the real KaTeX, a formula becomes KaTeX HTML, and TeX with an error becomes a marked line, not an exception.
// The fake KaTeX here records what it gets. The page test has a stub for marked, so it cannot check these rules.
// Usage: node tools/wingman/test-math.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../plugins/wingman')
const require = createRequire(path.join(PLUGIN, 'package.json'))
const { Marked } = require('marked')
const katex = require('katex')

// math.js is a script of the page, not a module: run it as the page does, and take its one global.
const world = {}
vm.runInNewContext(fs.readFileSync(path.join(PLUGIN, 'server/math.js'), 'utf8'), world)
const { wingmanMath } = world

const seen = []
const fake = { renderToString: (tex, o) => { seen.push([o.displayMode ? 'display' : 'inline', tex]); return `<m>${seen.length}</m>` } }
const parse = (src, k = fake) => { seen.length = 0; return new Marked(wingmanMath(k)).parse(src) }
const formulas = src => { parse(src); return seen.map(f => f.slice()) }

assert.deepEqual(formulas(String.raw`Take $a_i * b_i$ and $c_j * d_j$, with _words_.`), [['inline', 'a_i * b_i'], ['inline', 'c_j * d_j']])
assert.match(parse(String.raw`Take $a_i * b_i$ and $c_j * d_j$, with _words_.`), /^<p>Take <m>1<\/m> and <m>2<\/m>, with <em>words<\/em>\.<\/p>\n$/, 'the text around a formula is still Markdown')
assert.deepEqual(formulas('設 $x$ 為實數。'), [['inline', 'x']], 'a formula between CJK text')
assert.deepEqual(formulas(String.raw`The line $\mathbb{R}' = \mathbb{R} \cup \{\infty\}$ and $\{a\}$ and $\%$.`), [['inline', String.raw`\mathbb{R}' = \mathbb{R} \cup \{\infty\}`], ['inline', String.raw`\{a\}`], ['inline', String.raw`\%`]], 'a formula can end in an escaped character')
assert.deepEqual(formulas('- first $x^2$\n- second $y_1$'), [['inline', 'x^2'], ['inline', 'y_1']], 'a formula in a list item')
assert.deepEqual(formulas('The sum $$\\sum_{n=1}^{\\infty} n$$ has no limit.'), [['display', '\\sum_{n=1}^{\\infty} n']], 'a display formula in the middle of a line')

const aligned = String.raw`\begin{aligned} x &= 1 \\ y &= 2 \end{aligned}`
assert.deepEqual(formulas(`$$${aligned}$$`), [['display', aligned]], 'marked keeps the line break and the ampersand')
// A formula on its own lines is a block after an empty line, as in the extension of marked for KaTeX. The agent
// texts ask for the empty line.
assert.deepEqual(formulas('Before.\n\n$$\na\n+ b\n- c\n= d\n$$\nAfter.'), [['display', '\na\n+ b\n- c\n= d\n']], 'no line of a display formula starts a list')
assert.match(parse('Before.\n\n$$\na\n+ b\n- c\n= d\n$$\nAfter.'), /^<p>Before\.<\/p>\n<m>1<\/m>\n<p>After\.<\/p>\n$/, 'a display formula on its own lines is a block')
assert.match(parse('Before.\n\n$$\na\n=\nb\n---\nc\n$$\n\nAfter.'), /^<p>Before\.<\/p>\n<m>1<\/m>\n<p>After\.<\/p>\n$/, 'a line of only = or - in a display formula makes no heading')
// Directly after a line of text, the formula ends no paragraph. One line is still a display formula.
assert.match(parse('Before.\n$$x$$\nAfter.'), /^<p>Before\.\n<m>1<\/m>\nAfter\.<\/p>\n$/, 'with no empty line before it, a display formula stays in the paragraph')
assert.deepEqual(formulas('Before.\n$$x$$\nAfter.'), [['display', 'x']])
assert.match(parse('Before.\n$$\na\n=\nb\n$$\nAfter.'), /^<h1>/, 'known limit: with no empty line before it, a line of only = makes a heading')
assert.match(parse('Before.\n$$\na\n+ b\n$$\nAfter.'), /<ul>/, 'known limit: and a line that starts with + starts a list')
assert.equal(parse('a `code\n$$x$$\nmore` b'), new Marked().parse('a `code\n$$x$$\nmore` b'), 'a code span over lines keeps its dollar signs')

assert.deepEqual(formulas('It costs $5 and $10.'), [], 'two prices are not a formula')
assert.match(parse('It costs $5 and $10.'), /\$5 and \$10/)
assert.deepEqual(formulas(String.raw`It costs \$5 and \$10\$.`), [], 'an escaped dollar sign is a dollar sign')
assert.deepEqual(formulas('One $ sign, and $x with no end.'), [], 'a dollar sign with no partner stays text')
assert.deepEqual(formulas('Empty: $$$$ and $ $, and $$ $$.'), [], 'no empty formula')
assert.deepEqual(formulas('Code `$x_1$` stays.\n\n```\n$$\ny\n$$\n```'), [], 'code keeps its dollar signs')
assert.match(parse('Code `$x_1$` stays.'), /<code>\$x_1\$<\/code>/)
assert.deepEqual(formulas('It costs $10, and the code `$x_1$` stays.'), [], 'a price before a code span takes no dollar sign of the code')
assert.match(parse('It costs $10, and the code `$x_1$` stays.'), /<code>\$x_1\$<\/code>/)

// Text of a coding agent. The rules know money and code, not the shell: the agent puts shell text in code.
assert.deepEqual(formulas('run `$HOME/$USER` now, and `${A}/${B}`, and `"$@" "$#"`'), [], 'shell text in code is not a formula')
assert.deepEqual(formulas('run $HOME/$USER now'), [['inline', 'HOME/']], 'known limit: shell text outside code is a formula')
assert.deepEqual(formulas('The $n$th term, the $i$th row and the $k$s.'), [['inline', 'n'], ['inline', 'i'], ['inline', 'k']], 'a letter can follow a formula')
assert.deepEqual(formulas('from $5 to 6$ is a formula, and 6$7 is not: $a$7'), [['inline', '5 to 6']], 'no digit follows a formula, as in pandoc')
assert.deepEqual(formulas('It costs $5 ($x$ units).'), [['inline', '5 (']], 'known limit: a price takes the first dollar sign of a formula')
assert.deepEqual(formulas(String.raw`It costs \$5 ($x$ units).`), [['inline', 'x']], 'so the agent escapes the price')
assert.deepEqual(formulas('The PID is $$ and `echo $$` prints it.'), [], 'the $$ of a shell takes no dollar sign of the code')
assert.match(parse('The PID is $$ and `echo $$` prints it.'), /<code>echo \$\$<\/code>/)
assert.match(parse('a$$ b'), /^<p>a\$\$ b<\/p>\n$/, 'a $$ with no partner after one character changes no text')
assert.match(parse('x$$y$ z'), /^<p>x\$<m>1<\/m> z<\/p>\n$/, 'and adds no line break')
assert.deepEqual(formulas('A sum $a +\nb$ on two lines.'), [['inline', 'a +\nb']], 'an inline formula can have a line break, as in pandoc')
assert.deepEqual(formulas('No $a\n\nb$ over an empty line.'), [])
// Each text is a block alone: with text after it, marked ends the paragraph at the empty line before any rule here.
for (const src of ['$$a\\\n\nb$$', '$$a\\\n \t\nb$$', '$$\na\\\n\n$$'])
  assert.deepEqual(formulas(src), [], 'a backslash at the end of a line takes no formula over an empty line')
assert.deepEqual(formulas(String.raw`No $x\ $ with a space before the end, and $y$.`), [['inline', 'y']], 'a space after a backslash is a space before the last dollar sign')
assert.deepEqual(formulas('The accent $\\`{a}$ is TeX.'), [['inline', '\\`{a}']], 'a backquote after a backslash starts no code, so a formula can have it')
// A formula on its own lines has the rule of a formula in a line: no backquote. So it takes no dollar sign of a code
// block, which took the rest of the reply into the formula.
for (const src of ['$$ is the PID:\n```sh\nkill $$\n```\nEnd', '$$\na `b` c\n$$'])
  assert.equal(parse(src), new Marked().parse(src), src)

// Bold and italic text: marked looks for the partner of a `*` in the source, and must not find it in a formula.
for (const [src, tex, html] of [
  ['*the dual $V^*$*', 'V^*', /^<p><em>the dual <m>1<\/m><\/em><\/p>\n$/],
  ['**Claim: $f^{**}$ is convex**', 'f^{**}', /^<p><strong>Claim: <m>1<\/m> is convex<\/strong><\/p>\n$/],
  ['**$A^*A$ is positive**', 'A^*A', /^<p><strong><m>1<\/m> is positive<\/strong><\/p>\n$/],
  ['_where $x_1$ and $x_2$ hold_', 'x_1', /^<p><em>where <m>1<\/m> and <m>2<\/m> hold<\/em><\/p>\n$/],
  ['**Note:**$x$', 'x', /^<p><strong>Note:<\/strong><m>1<\/m><\/p>\n$/],
  ['**定理（一）**$n$ 為整數', 'n', /^<p><strong>定理（一）<\/strong><m>1<\/m> 為整數<\/p>\n$/],
]) { assert.equal(formulas(src)[0]?.[1], tex, src); assert.match(parse(src), html, src) }
assert.match(parse('*a* and $5 and *b*'), /<em>a<\/em> and \$5 and <em>b<\/em>/, 'text with no formula keeps its emphasis')
// marked gives the hook a copy in which each code span is `[aaa]`. A formula has no backquote, so in the copy no
// formula goes over such a part: these texts with no formula get the HTML that marked gives without the extension.
for (const src of ['*it costs $5* with `--fee`, in US$.', '**PID is $$** and `x` then $$.', 'Price: **$5** for `a`, **$**', '*a $5* [link](http://u/) b$ *c*'])
  assert.equal(parse(src), new Marked().parse(src), src)
// Known limit: in the copy, a link, an HTML tag and the text `[a]` look the same. A formula with one of them is no
// formula in the copy, so a `*` in it can end italic text, and then the formula is not drawn.
assert.equal(parse(String.raw`*the map $f: [a] \to V^*$ is* ok`), new Marked().parse(String.raw`*the map $f: [a] \to V^*$ is* ok`))

// Generated texts. A fixed seed gives the same texts each time.
let seed = 1
const below = n => { seed = (seed + 0x6D2B79F5) | 0; let z = Math.imul(seed ^ seed >>> 15, 1 | seed); z = z + Math.imul(z ^ z >>> 7, 61 | z) ^ z; return ((z ^ z >>> 14) >>> 0) % n }
const pick = list => list[below(list.length)]
// 1. A text in which the extension finds no formula gets the HTML of marked without the extension. The characters
// can make no bare URL: with a bare URL that has a `$`, this is not so (a known limit).
assert.notEqual(parse('**https://x.io/$a** and US$.'), new Marked().parse('**https://x.io/$a** and US$.'), 'known limit: a bare URL with a $ in bold text, and a later $')
for (let k = 0, none = 0; k < 20000 || assert.ok(none > 15000, `${none} texts with no formula`); k++) {
  let src = ''
  for (let n = 1 + below(12); n > 0; n--) src += pick(['$', '$', '*', '*', '_', 'a', ' ', '\\', '`', '[', ']', '~', '5', '\n', '<', '>', '(', ')'])
  const html = parse(src)
  if (!seen.length) { none++; assert.equal(html, new Marked().parse(src), JSON.stringify(src)) }
}
// 2. Around a formula, the text gets the bold and italic that marked gives to the same text with `$aaa$` in the
// place of the formula: a word of the same length, with the same first and last character.
const word = n => '$' + 'a'.repeat(n - 2) + '$'
const still = { renderToString: (tex, o) => { seen.push(tex); return word(tex.length + (o.displayMode ? 4 : 2)) } }
const part = deep => {
  const kind = below(deep ? 8 : 6)
  if (kind < 3) { const f = pick(['$x$', '$V^*$', '$a_i*b_i$', '$f^{**}$', '$x_1$', '$$y^*$$', '$a~~b$', '$\\{n\\}$']); return [f, word(f.length), 1] }
  if (kind < 6) { const t = pick(['a', '定理', 'Note:', '（一）', ' ', 'x y', '.', '`c`', '[l](u)', ', ']); return [t, t, 0] }
  const mark = pick(['*', '**', '_', '__', '~~']), inner = parts(deep - 1)
  return [mark + inner[0] + mark, mark + inner[1] + mark, inner[2]]
}
const parts = deep => { let out = ['', '', 0]; for (let n = 1 + below(4); n > 0; n--) { const p = part(deep); out = [out[0] + p[0], out[1] + p[1], out[2] + p[2]] } return out }
for (let k = 0, found = 0; k < 5000 || assert.ok(found > 3000, `${found} texts with each formula found`); k++) {
  const [src, plain, count] = parts(2), html = parse(src, still)
  // A text that starts with `~~~` is a code block, with no formula. A text that is one display formula is a block,
  // with no paragraph around it. In each other text, each formula is found.
  if (src.startsWith('~~~')) continue
  assert.equal(seen.length, count, JSON.stringify(src))
  if (count && !html.startsWith('$')) { found++; assert.equal(html, new Marked().parse(plain), JSON.stringify(src)) }
}

// The real KaTeX.
const real = parse(String.raw`$\frac{1}{n^s}$`, katex)
assert.match(real, /class="katex"/, 'KaTeX HTML')
assert.doesNotMatch(real, /\$/, 'no dollar sign is left')
assert.match(real, /<math/, 'MathML for a screen reader')
assert.doesNotMatch(real, /annotation|\\frac/, 'no TeX source in the MathML: DOMPurify removes the annotation tag and keeps its text, and a screen reader then reads the source after the formula')
assert.match(parse(String.raw`$$\frac{1}{n^s}$$`, katex), /class="katex-display"/, 'a display formula')
assert.match(parse(String.raw`$\frac{1$`, katex), /class="katex-error"/, 'TeX with an error shows as an error, and throws nothing')
// A reply can quote untrusted text. No formula loses the reply, and none holds the page for seconds.
const source = (src, why) => { const t = Date.now(), html = parse(src, katex); assert.match(html, /class="katex-error"/, why); assert.doesNotMatch(html, /class="katex"/, why); assert.ok(Date.now() - t < 1000, `${why}: ${Date.now() - t} ms`); return html }
// KaTeX throws RangeError on deep nesting, which throwOnError does not cover. The length limit stops the nesting that
// was seen to throw (3000 braces), so a KaTeX that throws stands in for the next such case.
assert.match(parse('before $x<y$ after', { renderToString() { throw new RangeError('Maximum call stack size exceeded') } }), /^<p>before <span class="katex-error" title="RangeError: Maximum call stack size exceeded" style="color:var\(--error\)">x&lt;y<\/span> after<\/p>\n$/, 'a formula that makes KaTeX throw shows as its source, and the reply stays')
for (const deep of ['$' + '{'.repeat(999) + 'x' + '}'.repeat(999) + '$', '$' + '\\sqrt{'.repeat(285) + 'x' + '}'.repeat(285) + '$', '$' + '{'.repeat(3000) + 'x' + '}'.repeat(3000) + '$']) {
  const t = Date.now(); assert.match(parse(deep, katex), /class="katex(-error)?"/); assert.ok(Date.now() - t < 1000, `deep nesting: ${Date.now() - t} ms`)
}
source(String.raw`$\def\a{${'x'.repeat(1500)}}${String.raw`\a`.repeat(50)}$`, 'a macro makes a short source into a long formula')
for (const def of ['\\gdef\\a{x}', '\\newcommand{\\a}{x}', '\\renewcommand{\\a}{x}', '\\let\\a=x', '\\global\\def\\a{x}']) source(`$${def} \\a$`, def)
source('$$' + 'x+'.repeat(1100) + 'x$$', 'a formula above the length limit')
assert.match(source('$\\def\\a{<b>&"}$', 'the source is escaped'), /\\def\\a\{&lt;b&gt;&amp;&quot;\}/)
assert.match(parse(String.raw`$\left( \frac{a}{b} \right) \le \letter$`, katex), /class="katex"/, '\\left and \\le define no macro')
assert.match(parse(String.raw`$\foo$`, katex), /color:var\(--error\)/, 'an unknown command has the error colour of the page')
// A short formula can ask for a very large size, which moves the rest of the reply far out of view. KaTeX limits
// each size above zero. Known limit: it does not limit a size below zero, and the page does not either.
for (const size of parse(String.raw`$\rule{1em}{100000em} \hspace{9999em} \kern 500em x$`, katex).match(/-?[0-9.]+em/g)) assert.ok(parseFloat(size) <= 50, `a size of ${size}`)
assert.match(parse(String.raw`$\raisebox{-100000em}{x}$`, katex), /vertical-align:-100000em/, 'known limit: a size below zero has no limit in the visible part')
// A long reply takes no seconds. A block extension with a `start` can: marked asks it for each paragraph, with the
// rest of the reply.
for (const [what, src] of [['10000 lines of $$a', '$$a\n'.repeat(10000)], ['20000 paragraphs with $$', 'a\n\n$$b\n'.repeat(20000)], ['40000 paragraphs', 'a b c\n\n'.repeat(40000)],
  ['20000 paragraphs with no empty line', 'a\n# h\n'.repeat(20000)], ['the same with a formula at the end', 'a\n# h\n'.repeat(20000) + '\n$$x$$\n'], ['the same with $$a', '$$a\n# h\n'.repeat(20000)]]) {
  const t = Date.now(); parse(src, katex); assert.ok(Date.now() - t < 1000, `${what}: ${Date.now() - t} ms`)
}
console.log('ok: the formulas of a reply go to KaTeX as written, and money and code stay text')
