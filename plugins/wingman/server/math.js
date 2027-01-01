// The formulas of a reply (#257): a marked extension that gives `$...$` and `$$...$$` to KaTeX. A script of the page,
// not a module: the page loads it after marked and KaTeX, and calls marked.use(wingmanMath(katex)).
// The formula must leave the text before marked reads it: marked changes `\\` to `\` and `&` to `&amp;` in a
// paragraph, a line that starts with `+` or `-` starts a list, and a `*` in a formula ends bold or italic text.
// DOMPurify still runs on the result, as for all HTML of a reply.
//
// Which text is a formula. The tool has few rules, and the agent that writes the reply does the rest (the skill
// tells it). An inline formula has the rules of pandoc, so that money stays text: no space after the first `$`, no
// space before the last, and no digit after the last (`$5 and $10` is not a formula). Two more rules, for each
// formula, in a line of text and on its own lines:
// - no backquote, so that a price or a `$$` before code takes no dollar sign of the code. A backquote after a
//   backslash starts no code, so a formula can have it;
// - no empty line.
// Known limits: the rules do not know the shell. Outside code, `$HOME/$USER`, `${A}/${B}` and two `$$` in one line
// are formulas, and so is `from $5 to 6$`. The agent puts shell text in code and writes another dollar sign as `\$`.
// A `$$...$$` formula on its own lines is a block only where a block starts, for example after an empty line or a
// heading. Directly after a line of text it stays
// in the paragraph: it is still a display formula, but marked reads its lines first, so a line that starts with
// `+`, `-`, `=` or `#` can start a list or a heading, and then the formula is not drawn. The agent puts an empty line
// before and after such a formula. A formula in the alternative text of an image becomes KaTeX markup.
// In bold or italic text, a bare URL that has a `$` (`https://x.io/$a`) and a later `$` are a formula in the copy of
// emStrongMask and not in the text, so that text can lose its mark. marked also gives the text to an extension in
// parts that end at a `$`, so a bare URL or an email address with a `$` next to it can become another link.
// In bold, italic or struck text, a formula that has a link, an HTML tag or the text `[a]`, and also a `*`, `_` or
// `~` that ends that text, is not drawn: the reply shows as it does without this extension.
//
// A reply can quote untrusted text, so a formula must not lose the reply or hold the page. Three cases show as their
// source, in the error colour: a formula above MAX characters, a formula that defines a macro, and a formula that
// makes KaTeX throw. Measured with KaTeX 0.19.8: a source of 2100 characters with one \def took 24 s, and deep
// nesting throws RangeError, which throwOnError does not cover. With no macro of its own, the slowest formula of MAX
// characters that was measured took 81 ms (a matrix of 1900 cells). Others took 11 ms to 31 ms. A formula also gives
// sizes (`\rule{1em}{100000em}`): MAX_SIZE is the limit of KaTeX for each size above zero, in em. Known limit: KaTeX
// does not limit a size below zero (`\raisebox{-100000em}{x}`) or the sum of many sizes, so such a formula makes the
// reply very tall. The page stays in use: the reader scrolls past it.
var wingmanMath = katex => {
  const MAX = 2000, MAX_SIZE = 50
  const DEFINES = /\\(?:[gex]?def|(?:future)?let|global|(?:re)?newcommand|providecommand)(?![A-Za-z])/
  const escape = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
  const asSource = (tex, why) => `<span class="katex-error" title="${escape(why)}" style="color:var(--error)">${escape(tex)}</span>`
  const render = (tex, displayMode) => {
    if (tex.length > MAX) return asSource(tex, `a formula of more than ${MAX} characters is not drawn`)
    if (DEFINES.test(tex)) return asSource(tex, 'a formula that defines a macro is not drawn')
    try {
      // KaTeX gives HTML for the eye and MathML for a screen reader. The MathML holds the TeX source in an annotation
      // tag. DOMPurify removes that tag and keeps its text, and a screen reader then reads the source after the
      // formula: take the tag out here, with its text. KaTeX escapes the source, so the text has no `<`.
      return katex.renderToString(tex, { displayMode, throwOnError: false, strict: 'ignore', errorColor: 'var(--error)', maxSize: MAX_SIZE })
        .replace(/<annotation[^>]*>[^<]*<\/annotation>/g, '')
    } catch (e) { return asSource(tex, String(e)) }
  }
  // One character of TeX, alone or after a backslash. Alone, it is not `$` and not a backquote. After a backslash it
  // can be each of the two: `\$` is a dollar sign and no end, and a backquote after a backslash starts no code. In
  // the two cases it is not the line break that starts an empty line. `not` is a lookahead for text that a formula
  // cannot go over.
  const BQ = '`', EMPTY = String.raw`(?!\n[ \t]*\n)`
  const tex = not => String.raw`(?:\\${EMPTY}[\s\S]|${EMPTY}${not}[^\\$${BQ}])`
  // Sticky patterns: each is tried at one place of the text, which lastIndex gives.
  const inlineOf = not => new RegExp(String.raw`\$(?![\s$])(${tex(not)}*?(?:\\\S|${not}[^\s\\$${BQ}]))\$(?![0-9])`, 'y')
  const displayOf = not => new RegExp(String.raw`\$\$(${tex(not)}+?)\$\$`, 'y')
  const block = new RegExp(String.raw` {0,3}\$\$(${tex('')}+?)\$\$[ \t]*(?:\n|$)`, 'y')
  const at = (re, src, i) => { re.lastIndex = i; const m = re.exec(src); return m && m[1].trim() ? m : undefined }
  const finder = not => {
    const display = displayOf(not), inline = inlineOf(not)
    return (src, i) => {
      const d = at(display, src, i)
      if (d) return { raw: d[0], text: d[1], displayMode: true }
      const m = at(inline, src, i)
      return m ? { raw: m[0], text: m[1], displayMode: false } : undefined
    }
  }
  const formulaAt = finder('')
  // For emStrongMask. marked gives that hook a copy of the text in which each code span, link and HTML tag is
  // `[aaa]` with the same length, and each escaped character is `++`. The backquotes of a code span are not in the
  // copy, so here a formula does not go over `[aaa]`: without this, a price before a code span and a later `$` are a
  // formula in the copy and not in the text, and bold text between them is lost. Limit: a formula that has a link, an
  // HTML tag or the text `[a]` is no formula in the copy, so a `*`, `_` or `~` in it can end bold, italic or struck
  // text, and marked then finds no formula there.
  const formulaInCopy = finder(String.raw`(?!\[a+\])`)
  return {
    extensions: [
      { name: 'mathBlock', level: 'block',
        // No `start`: a formula on its own lines is a block only where a block starts, for example after an empty line.
        // It ends no paragraph. marked asks `start` for each paragraph with the rest of the reply, so each answer
        // that reads that text makes a long reply slow, and the extension of marked for KaTeX has no `start` too.
        tokenizer: src => { const m = at(block, src, 0); return m ? { type: 'mathBlock', raw: m[0], text: m[1] } : undefined },
        renderer: t => render(t.text, true) + '\n' },
      { name: 'mathInline', level: 'inline',
        start: src => { const i = src.indexOf('$'); return i < 0 ? undefined : i },
        tokenizer: src => { const f = formulaAt(src, 0); return f ? { type: 'mathInline', ...f } : undefined },
        renderer: t => render(t.text, t.displayMode) },
    ],
    // marked finds the partner of a `*` or `_` in a copy of the text. Write letters over each formula in that copy,
    // so that a `*` in a formula ends no bold or italic text. The copy keeps its length, and the formula keeps its
    // first and last `$`: marked reads the character next to a `**` to decide if it can end bold text, and a letter
    // there gives another answer than the `$` of the text (`**Note:**$x$`).
    hooks: { emStrongMask: src => {
      let out = '', i = 0
      while (i < src.length) {
        const f = src[i] === '$' ? formulaInCopy(src, i) : undefined
        out += f ? '$' + 'a'.repeat(f.raw.length - 2) + '$' : src[i]
        i += f ? f.raw.length : 1
      }
      return out
    } },
  }
}
