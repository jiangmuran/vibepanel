import { describe, expect, it } from 'vitest'

import { adjustments, customPaths, presetPath } from './geometry'
import { parseXml } from './xml'

describe('presetPath', () => {
  it('draws the presets decks are made of, and nothing for one it does not know', () => {
    for (const p of ['rect', 'roundRect', 'ellipse', 'triangle', 'diamond', 'rightArrow', 'chevron', 'star5', 'hexagon', 'line', 'bentConnector3', 'donut', 'pie', 'can'])
      expect(presetPath(p, 100, 50, {}), p).not.toBeNull()
    expect(presetPath('somethingNew', 100, 50, {})).toBeNull()
  })

  it('takes a rounded rectangle\'s radius from its adjust value', () => {
    const d = presetPath('roundRect', 200, 100, { adj: 50000 })![0].d
    // Half the short side: the ends are semicircles.
    expect(d).toContain('A50 50')
  })

  it('draws a line without a fill', () => {
    expect(presetPath('line', 10, 10, {})![0]).toMatchObject({ fill: false, stroke: true })
  })
})

describe('adjustments and customPaths', () => {
  it('reads named adjust values', () => {
    const g = parseXml('<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 25000"/><a:gd name="bad" fmla="*/ 1 2 3"/></a:avLst></a:prstGeom>')!
    expect(adjustments(g)).toEqual({ adj: 25000 })
  })

  it('scales a custom path from its own space to the box, with arcs and closes', () => {
    const g = parseXml(
      '<a:custGeom><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="0"/></a:lnTo>' +
        '<a:arcTo wR="50" hR="50" stAng="0" swAng="5400000"/><a:close/></a:path><a:path w="10" h="10" fill="none"><a:moveTo><a:pt x="0" y="10"/></a:moveTo>' +
        '<a:lnTo><a:pt x="10" y="0"/></a:lnTo></a:path></a:pathLst></a:custGeom>',
    )!
    const paths = customPaths(g, 200, 100)
    expect(paths).toHaveLength(2)
    expect(paths[0].d).toMatch(/^M0 0 L200 0 A100 50/)
    expect(paths[0].d.endsWith('Z')).toBe(true)
    expect(paths[1]).toMatchObject({ d: 'M0 100 L200 0', fill: false })
  })
})
