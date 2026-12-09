import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// The app-wide stylesheet (styles/global.css) blocks every route's first render,
// so a block that only one lazily loaded page draws lives in a stylesheet that
// page's module imports (src/styles/<page>.css): Vite emits it with the page's chunk, the head renderer
// preloads it with the chunk on a direct hit (route-chunks.json), and Vite's
// preload helper waits for it before the page renders on an in-app visit.
//
// That holds only while the page is the one thing naming those classes. A class
// another page or a shared component also wears would be unstyled there until the
// reader happened to open the owning page first — and styled after, so a page's
// look would depend on the route the reader came from. So for each such stylesheet:
// - only its importer imports it;
// - its owner modules (the page and what only the page uses) are imported
//   statically by nothing outside the owners, so they stay in the page's chunk;
// - every selector requires a class that only the owners name: a string or
//   template literal anywhere else in src/ (or index.html) naming it fails.

const SRC = fileURLToPath(new URL('../src/', import.meta.url))

const SHEETS: Record<string, { importer: string; owners: string[] }> = {
  'styles/security.css': { importer: 'pages/Security.tsx', owners: ['pages/Security.tsx', 'components/SecurityPanels.tsx', 'components/WormholeSection.tsx', 'utils/security.ts'] },
  'styles/referendum.css': { importer: 'pages/Referendum.tsx', owners: ['pages/Referendum.tsx', 'components/VoteBubbles.tsx', 'components/voteBubbleLayout.ts', 'components/ReferendumProgress.tsx', 'components/gov/VoteEntry.tsx'] },
  'styles/curve.css': { importer: 'components/gov/CurveChart.tsx', owners: ['components/gov/CurveChart.tsx'] },
  'styles/revenue.css': { importer: 'pages/Revenue.tsx', owners: ['pages/Revenue.tsx', 'components/RevenueFlow.tsx', 'components/UserRevenueFlow.tsx', 'hooks/useRiverFullscreen.ts', 'hooks/flowLoop.ts', 'hooks/useRevenueFlowStream.ts', 'hooks/useUserRevenueFlowStream.ts'] },
  'styles/contract.css': { importer: 'components/ContractTab.tsx', owners: ['components/ContractTab.tsx', 'components/SourceBrowser.tsx', 'components/ContractWriteTab.tsx', 'components/ContractActivityTab.tsx', 'components/ContractWalletDialog.tsx', 'components/ProxyNote.tsx', 'components/RecentValueInput.tsx', 'utils/sourceTree.ts', 'utils/solidityHighlight.ts', 'verifyForm.ts', 'writeHistory.ts', 'contractWallet.ts', 'proxyDetect.ts'] },
  'styles/mcp.css': { importer: 'pages/Mcp.tsx', owners: ['pages/Mcp.tsx', 'mcpProbe.ts'] },
  'styles/governance.css': { importer: 'pages/Governance.tsx', owners: ['pages/Governance.tsx'] },
  'styles/notifications.css': { importer: 'pages/Notifications.tsx', owners: ['pages/Notifications.tsx', 'push.ts'] },
  'styles/intent.css': { importer: 'pages/Intent.tsx', owners: ['pages/Intent.tsx', 'components/IntentPriceChart.tsx', 'utils/intentChart.ts'] },
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)])
}
const SOURCES = files(SRC).filter(f => /\.tsx?$/.test(f)).map(f => relative(SRC, f).split('\\').join('/'))

interface Parsed { literals: string; staticImports: string[] }
function parse(file: string): Parsed {
  const text = readFileSync(join(SRC, file), 'utf8')
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const literals: string[] = []
  const staticImports: string[] = []
  const visit = (n: ts.Node) => {
    if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n)) literals.push(n.text + '${')
    else if (ts.isTemplateTail(n)) literals.push(n.text)
    else if (ts.isStringLiteralLike(n)) {
      const p = n.parent
      const prefix = ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.PlusToken && p.left === n
      literals.push(n.text + (prefix ? '${' : ''))
    }
    const typeOnly = (ts.isImportDeclaration(n) && n.importClause?.isTypeOnly) || (ts.isExportDeclaration(n) && n.isTypeOnly)
    if (!typeOnly && (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text.startsWith('.')) {
      const target = relative(SRC, resolve(SRC, dirname(file), n.moduleSpecifier.text)).split('\\').join('/')
      staticImports.push(target)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  // A template head or a concatenated string ends in `${`, so a class built as `foo-${x}` shows as a prefix.
  return { literals: literals.join('\n'), staticImports }
}
const PARSED = new Map(SOURCES.map(f => [f, parse(f)]))
const INDEX_HTML = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8')

const resolvesTo = (spec: string, file: string) => spec === file || spec === file.replace(/\.tsx?$/, '')

/** Every selector of every rule in a stylesheet, @media blocks included; comments dropped. */
function selectors(css: string): string[] {
  const out: string[] = []
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  let prelude = ''
  for (const ch of text) {
    if (ch === '{') {
      const p = prelude.trim()
      if (p && !p.startsWith('@') && !/^(from|to|\d+%)/.test(p)) out.push(...splitTop(p))
      prelude = ''
    } else if (ch === '}' || ch === ';') prelude = ''
    else prelude += ch
  }
  return out
}
function splitTop(s: string): string[] {
  const out: string[] = []
  let depth = 0, cur = ''
  for (const ch of s) {
    if (ch === '(' || ch === '[') depth++
    if (ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = '' } else cur += ch
  }
  return [...out, cur.trim()]
}
/** The class sets one selector can match with: :not() requires nothing, :is()/:where() any one alternative. */
function alternatives(sel: string): string[][] {
  const fn = /:(not|is|where)\(/.exec(sel)
  if (!fn) return [[...new Set([...sel.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map(m => m[1]))]]
  let depth = 1, i = fn.index + fn[0].length
  for (; depth; i++) { if (sel[i] === '(') depth++; else if (sel[i] === ')') depth-- }
  const [head, inner, tail] = [sel.slice(0, fn.index), sel.slice(fn.index + fn[0].length, i - 1), sel.slice(i)]
  if (fn[1] === 'not') return alternatives(head + tail)
  return splitTop(inner).flatMap(alt => alternatives(`${head} ${alt} ${tail}`))
}

const named = (cls: string, text: string) => {
  const esc = cls.replace(/[-]/g, '\\-')
  if (new RegExp(`(?<![\\w-])${esc}(?![\\w-])`).test(text)) return true
  // A class built from a literal prefix (`foo-${x}`, 'foo-' + x).
  return [...text.matchAll(/([A-Za-z][\w-]*-)\$\{/g)].some(m => cls.startsWith(m[1]) && cls.length > m[1].length)
}

describe('page stylesheets', () => {
  for (const [sheet, { importer, owners }] of Object.entries(SHEETS)) {
    describe(sheet, () => {
      const css = readFileSync(join(SRC, sheet), 'utf8')

      it('is imported by its page module only', () => {
        const importers = SOURCES.filter(f => PARSED.get(f)!.staticImports.some(s => s === sheet))
        expect(importers).toEqual([importer])
      })

      it('styles modules nothing outside the page imports statically', () => {
        for (const o of owners) expect(SOURCES, o).toContain(o)
        const leaks = SOURCES.filter(f => !owners.includes(f))
          .flatMap(f => PARSED.get(f)!.staticImports.filter(s => owners.some(o => resolvesTo(s, o))).map(s => `${f} imports ${s}`))
        expect(leaks).toEqual([])
      })

      it('requires, in every selector, a class only the page names', () => {
        const outside = SOURCES.filter(f => !owners.includes(f)).map(f => PARSED.get(f)!.literals).join('\n') + '\n' + INDEX_HTML
        const inside = owners.map(f => PARSED.get(f)!.literals).join('\n')
        const sels = selectors(css)
        expect(sels.length).toBeGreaterThan(0)
        const shared = sels.filter(sel => !alternatives(sel).every(classes => classes.some(c => named(c, inside) && !named(c, outside))))
        expect(shared).toEqual([])
      })
    })
  }
})
