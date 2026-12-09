import { describe, expect, it } from 'vitest'

import { readPptx } from './pptx'
import { sanitiseSvg } from './svg'
import { deck } from './testdeck'

const enc = new TextEncoder()

function decodeDataSvg(uri: string): string {
  expect(uri.startsWith('data:image/svg+xml;base64,')).toBe(true)
  expect(uri.startsWith('blob:')).toBe(false)
  const bin = atob(uri.slice('data:image/svg+xml;base64,'.length))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

describe('sanitiseSvg', () => {
  it('preserves SMIL <animate>, <animateTransform>, <animateMotion> and CSS @keyframes as a data: URI', () => {
    const src = `<?xml version="1.0" encoding="UTF-8"?>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
        <defs>
          <linearGradient id="g1"><stop offset="0%" stop-color="#12694b"/><stop offset="100%" stop-color="#ff8a5b"/></linearGradient>
          <path id="track" d="M10,50 C30,10 70,90 90,50"/>
        </defs>
        <style><![CDATA[
          @keyframes pulse { 0% { opacity: 0.4; } 50% { opacity: 1; } 100% { opacity: 0.4; } }
          .ring { animation: pulse 2s infinite; fill: url(#g1); }
        ]]></style>
        <circle class="ring" cx="50" cy="50" r="20">
          <animate attributeName="r" values="16;24;16" dur="1.5s" repeatCount="indefinite"/>
          <animateTransform attributeName="transform" type="rotate" from="0 50 50" to="360 50 50" dur="4s" repeatCount="indefinite"/>
        </circle>
        <circle r="4" fill="#12694b">
          <animateMotion dur="3s" repeatCount="indefinite"><mpath href="#track"/></animateMotion>
        </circle>
        <use href="#track" stroke="#333" fill="none"/>
      </svg>`
    const uri = sanitiseSvg(enc.encode(src))
    expect(uri).not.toBeNull()
    const xml = decodeDataSvg(uri!)
    expect(xml).toContain('<animate ')
    expect(xml).toContain('attributeName="r"')
    expect(xml).toContain('<animateTransform ')
    expect(xml).toContain('<animateMotion ')
    expect(xml).toContain('<mpath href="#track"/>')
    expect(xml).toContain('@keyframes pulse')
    expect(xml).toContain('fill: url(#g1)')
    expect(xml).toContain('<use href="#track"')
  })

  it('decodes UTF-16 BOM SVGs and rejects non-SVG input', () => {
    const text = '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'
    const utf16le = new Uint8Array(2 + text.length * 2)
    utf16le[0] = 0xff
    utf16le[1] = 0xfe
    for (let i = 0; i < text.length; i++) utf16le[2 + i * 2] = text.charCodeAt(i)
    const uri = sanitiseSvg(utf16le)
    expect(uri).not.toBeNull()
    const xml = decodeDataSvg(uri!)
    expect(xml).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(xml).toContain('<rect width="10" height="10"/>')

    expect(sanitiseSvg(new Uint8Array(0))).toBeNull()
    expect(sanitiseSvg(enc.encode('<html><body>not svg</body></html>'))).toBeNull()
    expect(sanitiseSvg(enc.encode('not xml at all'))).toBeNull()
  })

  it('strips <!DOCTYPE> / <!ENTITY> billion-laughs payloads completely', () => {
    const bomb = `<?xml version="1.0"?>
      <?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>
      <!DOCTYPE lolz [
        <!ENTITY lol "lol>lol">
        <!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
        <!ENTITY lol2 "&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;">
      ]>
      <svg xmlns="http://www.w3.org/2000/svg"><text>&lol2;</text></svg>`
    const xml = decodeDataSvg(sanitiseSvg(enc.encode(bomb))!)
    expect(xml).not.toMatch(/<!DOCTYPE/i)
    expect(xml).not.toMatch(/<!ENTITY/i)
    expect(xml).not.toMatch(/xml-stylesheet/i)
    expect(xml).not.toContain('lol>lol')
    expect(xml).toContain('<text>&amp;lol2;</text>')
  })

  it('strips <script>, <foreignObject>, media/frame/meta elements and XHTML namespace smuggling', () => {
    const hostile = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xhtml="http://www.w3.org/1999/xhtml">
      <script>fetch('/api/sessions')</script>
      <svg:script>alert(1)</svg:script>
      <foreignObject width="100" height="100">
        <body xmlns="http://www.w3.org/1999/xhtml"><iframe src="https://evil.example"/></body>
      </foreignObject>
      <iframe><p>x</p></iframe>
      <Frame src="https://evil.example"/>
      <object data="https://evil.example"/><embed src="https://evil.example"/><applet code="Evil"/>
      <meta http-equiv="refresh" content="0;url=https://evil.example"/>
      <base href="https://evil.example/"/>
      <link rel="stylesheet" href="https://evil.example/a.css"/>
      <audio src="https://evil.example/a.mp3"/><video src="https://evil.example/v.mp4"/><portal src="https://evil.example"/>
      <xhtml:div>smuggled</xhtml:div>
      <div xmlns="http://www.w3.org/1999/xhtml">smuggled2</div>
      <rect width="10" height="10"/>
    </svg>`
    const xml = decodeDataSvg(sanitiseSvg(enc.encode(hostile))!)
    expect(xml).not.toMatch(/<(?:script|foreignObject|iframe|frame|object|embed|applet|meta|base|link|audio|video|portal)\b/i)
    expect(xml).not.toContain('fetch(')
    expect(xml).not.toContain('alert(1)')
    expect(xml).not.toContain('smuggled')
    expect(xml).not.toContain('1999/xhtml')
    expect(xml).toContain('<rect width="10" height="10"/>')
  })

  it('strips DOM and SMIL on* timing event attributes and SMIL href/event mutation bypasses', () => {
    const hostile = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" ONERROR="alert(2)" onfocusin="alert(3)">
      <a href="#ok" onclick="alert(4)">
        <set attributeName="href" to="javascript:alert(5)"/>
        <set attributeName="xlink:href" to="https://evil.example"/>
        <animate attributeName="href" values="#a;javascript:alert(6)"/>
        <animate attributeName="onload" to="alert(7)"/>
        <rect width="20" height="20" onmouseover="alert(8)">
          <animate attributeName="width" from="10" to="30" dur="1s" onbegin="alert(9)" onend="alert(10)" onrepeat="alert(11)"/>
        </rect>
      </a>
    </svg>`
    const xml = decodeDataSvg(sanitiseSvg(enc.encode(hostile))!)
    expect(xml).not.toMatch(/\bon[a-z]+\s*=/i)
    expect(xml).not.toContain('javascript:')
    expect(xml).not.toContain('evil.example')
    expect(xml).not.toMatch(/attributeName="(?:href|xlink:href|onload)"/i)
    // The safe width animation survives with its SMIL timing handlers stripped.
    expect(xml).toContain('attributeName="width"')
    expect(xml).toContain('from="10"')
    expect(xml).toContain('to="30"')
  })

  it('strips external and nested-SVG URLs while keeping #fragment and inline raster data: URIs', () => {
    const pngData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const src = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
      <style>
        @import "https://evil.example/steal.css";
        @\\69 mport url("https://evil.example/escaped.css");
        .bad {
          background-image: url("https://evil.example/track.png");
          mask: u\\72 l(//evil.example/mask.svg#m);
          width: expression(alert(1));
          -moz-binding: url("https://evil.example/xbl.xml#x");
          behavior: url(script.htc);
        }
        .good {
          fill: url(#localGrad);
          background-image: url("${pngData}");
        }
      </style>
      <image id="ext1" href="https://evil.example/track.png"/>
      <image id="ext2" xlink:href="//evil.example/track2.png"/>
      <image id="nestedSvg" href="data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+"/>
      <image id="jsHref" href="javascript:alert(1)"/>
      <image id="okPng" href="${pngData}"/>
      <rect fill="url(https://evil.example/paint.svg#p)" style="fill: url(https://evil.example/s.svg#p); stroke: url(#localGrad)"/>
    </svg>`
    const xml = decodeDataSvg(sanitiseSvg(enc.encode(src))!)
    expect(xml).not.toContain('evil.example')
    expect(xml).not.toMatch(/@import/i)
    expect(xml).not.toMatch(/expression\s*\(/i)
    expect(xml).not.toMatch(/-moz-binding/i)
    expect(xml).not.toMatch(/behavior\s*:/i)
    expect(xml).not.toContain('data:image/svg')
    expect(xml).not.toContain('javascript:')
    expect(xml).toContain('url(#localGrad)')
    expect(xml).toContain(`href="${pngData}"`)
    expect(xml).toContain('<image id="ext1"/>')
    expect(xml).toContain('<image id="ext2"/>')
  })

  it('stores SVG media in readPptx as a sanitised data:image/svg+xml;base64 URI rather than a Blob', async () => {
    const picXml = `<p:pic><p:nvPicPr><p:cNvPr id="4" name="Anim"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rSvg"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr></p:pic>`
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>evil()</script><circle cx="10" cy="10" r="5"><animate attributeName="r" values="5;8;5" dur="1s"/></circle></svg>`
    const d = await readPptx(
      deck({
        slides: [picXml],
        slideRels: [[['rSvg', 'image', '../media/anim.svg']]],
        parts: { 'ppt/media/anim.svg': rawSvg },
      }),
    )
    const item = d.media.get('ppt/media/anim.svg')
    expect(typeof item).toBe('string')
    const xml = decodeDataSvg(item as string)
    expect(xml).not.toContain('evil()')
    expect(xml).not.toContain('onload')
    expect(xml).toContain('<animate attributeName="r"')
  })
})
