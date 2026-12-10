import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ICON_ORIGIN, ICON_PAGES, ICON_PATHS } from '../../api/src/routes/pagePreconnects'
import { SECURITY_SECTIONS } from '../src/router'

// The head renderer opens the icon host's connection on the pages listed in
// ICON_PAGES (api/src/routes/pagePreconnects.ts). That list was measured, and a
// page that starts or stops drawing icons would leave it behind without a sound:
// a missing page loads its first icons a connection late, an extra one opens a
// connection nothing uses. So the list is checked against what the code can draw.
//
// A page "can draw an icon" when a view App.tsx loads from its file reaches,
// through the components and helpers it names (imports, JSX, calls, lazily loaded
// views), a declaration that writes an icon-host URL — components/ui.tsx's icon
// URL builders. That follows every branch and every tab, so it over-approximates
// a first view; a page that can draw icons but requests none on its first view is
// named in FIRST_VIEW_WITHOUT_ICONS with what draws them, and a page file whose
// views differ by path is narrowed by ICON_PATHS, checked view by view below.

const FIRST_VIEW_WITHOUT_ICONS: Record<string, string> = {
  Account: 'the overview draws none; the holdings treemap\'s focused detail and the other tabs do',
  Dashboard: 'only the hero search\'s results draw them, once someone types',
}

const SRC = fileURLToPath(new URL('../src/', import.meta.url))
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])
const SOURCES = walk(SRC).filter(f => /\.tsx?$/.test(f)).map(f => relative(SRC, f).split('\\').join('/'))

function resolveSpec(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  const base = relative(SRC, resolve(SRC, dirname(from), spec)).split('\\').join('/')
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(c => SOURCES.includes(c)) ?? null
}

/** `<file>#<name>`: one top-level declaration. */
type Key = string
interface Module { sf: ts.SourceFile; decls: Map<string, ts.Node>; imports: Map<string, Key>; exports: Map<string, Key> }

const hasModifier = (n: ts.Node, kind: ts.SyntaxKind) => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some(m => m.kind === kind)

const MODULES = new Map<string, Module>(SOURCES.map(file => {
  const sf = ts.createSourceFile(file, readFileSync(join(SRC, file), 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const m: Module = { sf, decls: new Map(), imports: new Map(), exports: new Map() }
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.importClause && !st.importClause.isTypeOnly) {
      const target = resolveSpec(file, st.moduleSpecifier.text)
      if (!target) continue
      if (st.importClause.name) m.imports.set(st.importClause.name.text, `${target}#default`)
      const named = st.importClause.namedBindings
      if (named && ts.isNamedImports(named)) for (const el of named.elements) if (!el.isTypeOnly) m.imports.set(el.name.text, `${target}#${(el.propertyName ?? el.name).text}`)
    } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
      m.decls.set(st.name.text, st)
      if (hasModifier(st, ts.SyntaxKind.ExportKeyword)) m.exports.set(hasModifier(st, ts.SyntaxKind.DefaultKeyword) ? 'default' : st.name.text, `${file}#${st.name.text}`)
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) {
        m.decls.set(d.name.text, d)
        if (hasModifier(st, ts.SyntaxKind.ExportKeyword)) m.exports.set(d.name.text, `${file}#${d.name.text}`)
      }
    } else if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) {
      m.exports.set('default', `${file}#${st.expression.text}`)
    } else if (ts.isExportDeclaration(st) && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) {
      const target = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? resolveSpec(file, st.moduleSpecifier.text) : file
      if (target) for (const el of st.exportClause.elements) m.exports.set(el.name.text, `${target}#${(el.propertyName ?? el.name).text}`)
    }
  }
  return [file, m]
}))

/** The declaration an exported name stands for, through re-exports. */
function declOf(key: Key, hops = 0): Key {
  const [file, name] = key.split('#')
  const m = MODULES.get(file)
  if (!m || m.decls.has(name) || hops > 10) return key
  const next = m.exports.get(name)
  return next && next !== key ? declOf(next, hops + 1) : key
}

/** The declarations a node names: local ones, imported ones, and lazily imported modules. */
function references(file: string, node: ts.Node, self?: string): Set<Key> {
  const m = MODULES.get(file)!
  const out = new Set<Key>()
  const visit = (n: ts.Node) => {
    const p = n.parent
    const isName = (p && ts.isPropertyAccessExpression(p) && p.name === n) || (p && ts.isPropertyAssignment(p) && p.name === n) || (p && ts.isJsxAttribute(p))
    if (ts.isIdentifier(n) && !isName && n.text !== self) {
      if (m.decls.has(n.text)) out.add(`${file}#${n.text}`)
      else if (m.imports.has(n.text)) out.add(declOf(m.imports.get(n.text)!))
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) {
      const target = resolveSpec(file, n.arguments[0].text)
      if (target) out.add(declOf(`${target}#default`))
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return out
}

const EDGES = new Map<Key, Set<Key>>()
const SEEDS = new Set<Key>()
for (const [file, m] of MODULES) for (const [name, node] of m.decls) {
  const key = `${file}#${name}`
  EDGES.set(key, references(file, node, name))
  const writesIconUrl = (n: ts.Node): boolean =>
    ((ts.isStringLiteralLike(n) || ts.isTemplateHead(n)) && n.text.startsWith(`${ICON_ORIGIN}/`)) || ts.forEachChild(n, writesIconUrl) === true
  if (writesIconUrl(node)) SEEDS.add(key)
}

/** Every declaration that reaches an icon URL. */
const DRAWS = (() => {
  const reverse = new Map<Key, Key[]>()
  for (const [from, tos] of EDGES) for (const to of tos) reverse.set(to, [...(reverse.get(to) ?? []), from])
  const seen = new Set(SEEDS)
  const queue = [...SEEDS]
  while (queue.length) for (const from of reverse.get(queue.pop()!) ?? []) if (!seen.has(from)) { seen.add(from); queue.push(from) }
  return seen
})()

/** Page file → the views App.tsx loads from it. */
const VIEWS = (() => {
  const app = readFileSync(join(SRC, 'App.tsx'), 'utf8')
  const views = new Map<string, string[]>()
  for (const [, file, name] of app.matchAll(/lazyView\(\(\) => import\('\.\/pages\/([A-Za-z0-9]+)'\)(?:\.then\(m => \(\{ default: m\.([A-Za-z0-9]+) \}\)\))?/g)) {
    views.set(file, [...(views.get(file) ?? []), name ?? 'default'])
  }
  return views
})()
const canDraw = (page: string) => (VIEWS.get(page) ?? []).some(view => DRAWS.has(declOf(`pages/${page}.tsx#${view}`)))
const DRAWING_PAGES = [...VIEWS.keys()].filter(canDraw).sort()

describe('the pages that open the icon connection', () => {
  it('derives from the code: icon URLs are written in one place, and pages are found', () => {
    expect([...SEEDS].every(k => k.startsWith('components/ui.tsx#')), [...SEEDS].join(', ')).toBe(true)
    expect(SEEDS.size).toBeGreaterThan(0)
    expect(VIEWS.size).toBeGreaterThan(40)
    expect(canDraw('Assets')).toBe(true)
    expect(canDraw('Blocks')).toBe(false)
  })

  it('names every page whose code can draw an icon, unless its first view draws none', () => {
    const unlisted = DRAWING_PAGES.filter(p => !Object.hasOwn(ICON_PAGES, p) && !Object.hasOwn(FIRST_VIEW_WITHOUT_ICONS, p))
    expect(unlisted).toEqual([])
  })

  it('names no page that cannot draw one, and no exception that is stale', () => {
    expect(Object.keys(ICON_PAGES).filter(p => !canDraw(p))).toEqual([])
    expect(Object.keys(FIRST_VIEW_WITHOUT_ICONS).filter(p => !canDraw(p) || Object.hasOwn(ICON_PAGES, p))).toEqual([])
  })

  // The Security page renders one section per path (router.tsx SECURITY_SECTIONS),
  // chosen by the switch in its body; only the sections that can draw an icon open
  // the connection.
  it('narrows a page file to the paths whose view can draw one', () => {
    expect(Object.keys(ICON_PATHS)).toEqual(['Security'])
    const file = 'pages/Security.tsx'
    const { sf } = MODULES.get(file)!
    const sections = new Map<string | null, boolean>()
    const visit = (n: ts.Node) => {
      if (ts.isSwitchStatement(n) && n.expression.getText(sf) === 'section') {
        for (const clause of n.caseBlock.clauses) if (ts.isCaseClause(clause)) {
          const section = ts.isStringLiteral(clause.expression) ? clause.expression.text : null
          const refs = clause.statements.flatMap(st => [...references(file, st)])
          sections.set(section, refs.some(r => DRAWS.has(r)))
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
    expect([...sections.keys()].sort()).toEqual([null, ...SECURITY_SECTIONS].sort())
    for (const [section, draws] of sections) {
      const path = section ? `/security/${section}` : '/security'
      expect(ICON_PATHS.Security.test(path), path).toBe(draws)
    }
  })
})
