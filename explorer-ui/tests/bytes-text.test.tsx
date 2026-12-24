import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { ProposalCall } from '../src/components/ProposalCall'
import { ParamsTable } from '../src/components/ui'
import { utf8Hex } from '../src/proposeLogic'
import { textOfBytes } from '../src/utils/bytesText'
import { summarizeCall } from '../src/utils/whatThisDoes'

const NOTE = 'Idle funds awaiting rebalance.\nVault: main → “größer” 🦩'

describe('bytes that are text', () => {
  it('reads UTF-8 with its line breaks', () => {
    expect(textOfBytes(utf8Hex(NOTE))).toBe(NOTE)
  })
  it('leaves accounts, calldata, broken UTF-8 and anything not hex as they are', () => {
    expect(textOfBytes('0x6d6f646c70792f74727372790000000000000000000000000000000000000000')).toBeNull()
    expect(textOfBytes(`0xa9059cbb${'0'.repeat(24)}${'ab'.repeat(20)}`)).toBeNull()
    expect(textOfBytes('0xfffe0e2a9e54037163e1035777116dd2bd6a9b042dd2c9d7950e259b39228b11')).toBeNull()
    expect(textOfBytes(`${utf8Hex('hello there')}c3`)).toBeNull()
    for (const v of ['0x', '0x123', 'hello there', 12, null]) expect(textOfBytes(v)).toBeNull()
  })
  it('does not trust a few bytes to be text unless told they are', () => {
    expect(textOfBytes(utf8Hex('gm'))).toBeNull()
    expect(textOfBytes(utf8Hex('gm'), 1)).toBe('gm')
  })
  it('keeps bytes that would reorder or hide the text around them', () => {
    for (const mark of ['\u202e', '\u2066', '\u200f', '\ufeff', '\u0007']) expect(textOfBytes(utf8Hex(`pays alice ${mark}nothing`))).toBeNull()
  })
})

describe('where a reader meets them', () => {
  it('quotes a remark in what the call does', () => {
    const does = (remark: string) => summarizeCall({ pallet: 'System', method: 'remark', args: { remark } }).parts
    expect(does(utf8Hex(NOTE))).toEqual([{ t: 'text', v: 'Writes a note on chain; it changes nothing else:' }, { t: 'quote', v: NOTE }])
    expect(does('0x00')).toEqual([{ t: 'text', v: 'Writes a note on chain; it changes nothing else' }])
    expect(does(utf8Hex('a'.repeat(2_000)))[1]).toEqual({ t: 'quote', v: `${'a'.repeat(600)}…` })
  })
  it('shows the words in the decoded call, with the bytes in the title and never as markup', () => {
    const remark = utf8Hex('<b>hello there</b>')
    const html = renderToStaticMarkup(<ProposalCall hash={null} call={{ pallet: 'System', callName: 'remark', args: { remark }, encoded: null, byteLength: 20, decodeError: null }} />)
    expect(html).toContain('&lt;b&gt;hello there&lt;/b&gt;')
    expect(html).toContain(`title="${remark}"`)
  })
  it('reads a remark however short, and only a remark', () => {
    const gm = utf8Hex('gm!!')
    const args = { remark: gm, selector: gm }
    const table = renderToStaticMarkup(<ParamsTable args={args} />)
    expect(table.match(/>gm!!</g)).toHaveLength(1)
    const call = renderToStaticMarkup(<ProposalCall hash={null} call={{ pallet: 'System', callName: 'remark', args, encoded: null, byteLength: 6, decodeError: null }} />)
    expect(call.match(/>gm!!</g)).toHaveLength(1)
  })
  it('shows both in a parameter table, and leaves an address an address', () => {
    const remark = utf8Hex('hello there')
    const html = renderToStaticMarkup(<ParamsTable args={{ remark, code: '0xdeadbeefdeadbeef' }} />)
    expect(html).toContain('hello there')
    expect(html).toContain(remark)
    expect(html).toContain('>0xdeadbeefdeadbeef<')
  })
})
