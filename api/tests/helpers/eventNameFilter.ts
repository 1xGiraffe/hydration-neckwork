// What a view's WHERE says about ONE event name, whatever the rest of the event holds: a small
// three-valued reading of SQL conditions. `false` means no event of that name can pass;
// anything the reader does not understand is `null` (it might pass), never `false`.

type Verdict = boolean | null
type Token = { text: string; string?: string }

function tokenize(sql: string): Token[] {
  const tokens: Token[] = []
  const pattern = /\s+|'((?:[^'\\]|\\.|'')*)'|[A-Za-z_][\w.]*|\d[\w.]*|!=|<>|<=|>=|->|\|\||[^\s\w]/gy
  for (let m = pattern.exec(sql); m; m = pattern.exec(sql)) {
    if (m[1] != null) tokens.push({ text: m[0], string: m[1] })
    else if (m[0].trim()) tokens.push({ text: m[0] })
  }
  return tokens
}

const likePattern = (like: string) => new RegExp(`^${like.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '[\\s\\S]*').replace(/_/g, '[\\s\\S]')}$`)

/** `wants(name)` for a condition; `column` says which spellings are the event's own name. */
function readCondition(tokens: Token[], isEventName: (text: string) => boolean): (name: string) => Verdict {
  let at = 0
  const word = (i: number) => tokens[i]?.string == null ? tokens[i]?.text.toUpperCase() : undefined
  type Read = (name: string) => Verdict
  const unknown: Read = () => null

  function either(): Read {
    const parts = [both()]
    while (word(at) === 'OR') { at++; parts.push(both()) }
    return name => { const all = parts.map(p => p(name)); return all.includes(true) ? true : all.includes(null) ? null : false }
  }
  function both(): Read {
    const parts = [negated()]
    while (word(at) === 'AND') { at++; parts.push(negated()) }
    return name => { const all = parts.map(p => p(name)); return all.includes(false) ? false : all.includes(null) ? null : true }
  }
  function negated(): Read {
    if (word(at) !== 'NOT') return term()
    at++
    const inner = negated()
    return name => { const v = inner(name); return v == null ? null : !v }
  }
  const ends = (i: number) => i >= tokens.length || ['AND', 'OR', ')'].includes(word(i)!)
  function skipTerm(): void {
    for (let depth = 0; at < tokens.length && (depth > 0 || !ends(at)); at++) depth += word(at) === '(' ? 1 : word(at) === ')' ? -1 : 0
  }
  function term(): Read {
    const start = at
    if (word(at) === '(') {
      at++
      const inner = either()
      if (word(at) === ')') { at++; if (ends(at)) return inner }
      at = start
      skipTerm()
      return unknown
    }
    skipTerm()
    return comparison(tokens.slice(start, at))
  }
  function comparison(t: Token[]): Read {
    const w = t.map(x => x.string == null ? x.text.toUpperCase() : '')
    if (w[0] === 'STARTSWITH' && t.length === 6 && isEventName(t[2].text) && t[4].string != null) return name => name.startsWith(t[4].string!)
    if (!t.length || t[0].string != null || !isEventName(t[0].text)) return unknown
    const not = w[1] === 'NOT'
    const op = w[not ? 2 : 1], rest = t.slice(not ? 3 : 2)
    const flip = (read: (name: string) => boolean): Read => name => read(name) !== not
    if (op === 'LIKE' && rest.length === 1 && rest[0].string != null) return flip(name => likePattern(rest[0].string!).test(name))
    if (op === 'IN' && rest[0]?.text === '(' && rest.at(-1)?.text === ')') {
      const items = rest.slice(1, -1)
      if (items.length && items.every((x, i) => i % 2 ? x.text === ',' : x.string != null)) return flip(name => items.some(x => x.string === name))
    }
    if (!not && rest.length === 1 && rest[0].string != null) {
      if (op === '=') return name => name === rest[0].string
      if (op === '!=' || op === '<>') return name => name !== rest[0].string
    }
    return unknown
  }

  const read = either()
  return at === tokens.length ? read : unknown
}

/** The condition of the WHERE right after `FROM <table>` in a SELECT, or null when none follows. */
function whereAfter(select: string, table: string): string | null {
  const from = new RegExp(`\\bFROM\\s+${table.replace('.', '\\.')}(?!\\w)\\s*`).exec(select)
  if (!from) throw new Error(`does not read ${table}`)
  const rest = select.slice(from.index + from[0].length)
  const where = /^WHERE\s+/.exec(rest)
  if (!where) return null
  const body = rest.slice(where[0].length)
  let depth = 0
  for (const m of body.matchAll(/'(?:[^'\\]|\\.|'')*'|[()]|\b(?:GROUP BY|ORDER BY|HAVING|LIMIT|UNION|SETTINGS|ARRAY JOIN|LEFT ARRAY JOIN)\b/g)) {
    if (m[0] === '(') depth++
    else if (m[0] === ')') { if (--depth < 0) return body.slice(0, m.index) }
    else if (m[0][0] !== "'" && depth === 0) return body.slice(0, m.index)
  }
  return body
}

/**
 * Whether a SELECT over `table` could keep an event of the given name: false only when its
 * WHERE rules the name out by itself.
 */
export function couldWant(select: string, table: string): (name: string) => boolean {
  const where = whereAfter(select, table)
  if (where == null) return () => true
  // A SELECT alias takes a column's name over in WHERE, so a bare event_name is the event's
  // own only while nothing else is called that.
  const taken = /(?<!\bevent_name\s+)\bAS\s+event_name\b/i.test(select)
  const qualified = `${table.split('.').pop()}.event_name`
  const read = readCondition(tokenize(where), text => text === qualified || (text === 'event_name' && !taken))
  return name => read(name) !== false
}
