import { describe, expect, it } from 'vitest'

import { child, descendants, parseXml, unescapeXml } from './xml'

describe('parseXml', () => {
  it('reads elements by local name, attributes as written, and text', () => {
    const x = parseXml('<?xml version="1.0"?><p:sp a="1" r:id=\'rId2\'><a:t>one &amp; two</a:t><a:t><![CDATA[<three>]]></a:t></p:sp>')!
    expect(x.name).toBe('sp')
    expect(x.attrs).toEqual({ a: '1', 'r:id': 'rId2' })
    expect(descendants(x, 't').map((t) => t.text)).toEqual(['one & two', '<three>'])
  })

  it('keeps a > inside an attribute value', () => {
    const x = parseXml('<a v="x>y"><b/></a>')!
    expect(x.attrs.v).toBe('x>y')
    expect(child(x, 'b')).toBeDefined()
  })

  it('expands no entity a file declares: a DOCTYPE is skipped unread', () => {
    // The billion laughs, cut short: the reader knows five entities and
    // numbers, and a declared one stays the text it was written as.
    const src = '<!DOCTYPE x [<!ENTITY lol "lollollol"><!ENTITY lol2 "&lol;&lol;&lol;">]><x>&lol2;</x>'
    const x = parseXml(src)!
    expect(x.name).toBe('x')
    expect(x.text).toBe('&lol2;')
  })

  it('reads nothing inside a DOCTYPE\'s declarations as an element, even past a > in a quoted value', () => {
    const x = parseXml('<!DOCTYPE x [<!ENTITY a "1>2 <decoy b=\'c\'/>">]><x/>')!
    expect(x.name).toBe('x')
    expect(descendants(x, 'decoy')).toHaveLength(0)
  })

  it('reads the predefined entities and numeric references, and refuses a reference past Unicode', () => {
    expect(unescapeXml('&lt;&gt;&quot;&apos;&amp;&#65;&#x4e2d;')).toBe('<>"\'&A中')
    expect(unescapeXml('&#x110000;&#xD800;')).toBe('��')
    expect(unescapeXml('&unknown;')).toBe('&unknown;')
  })

  it('forgives what a viewer should: an unclosed element, a stray close', () => {
    const x = parseXml('<a><b><c>text</b></q></a>')!
    expect(descendants(x, 'c')[0].text).toBe('text')
  })

  it('drops what is nested past the depth it was given, rather than recursing into it', () => {
    const deep = '<e>'.repeat(50) + 'x' + '</e>'.repeat(50)
    const x = parseXml(deep, 10)!
    let depth = 0
    for (let n: typeof x | undefined = x; n; n = n.children[0]) depth++
    expect(depth).toBeLessThanOrEqual(10)
  })

  it('answers null for no element at all', () => {
    expect(parseXml('')).toBeNull()
    expect(parseXml('just text')).toBeNull()
  })
})
