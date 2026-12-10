import { describe, expect, it } from 'vitest'

import { isReply } from './reply'

const E = '\u001b'

describe('a terminal answering its program is not a person typing', () => {
  it('drops the answers a terminal sends on its own', () => {
    for (const a of [
      `${E}[?1;2c`, // primary device attributes
      `${E}[>0;276;0c`, // secondary
      `${E}[12;40R`, // cursor position
      `${E}[0n`, // status
      `${E}[?996;1n`, // colour scheme report
      `${E}[8;24;80t`, // window size
      `${E}[?2026;2$y`, // mode report
      `${E}P>|xterm.js(5.5)${E}\\`, // version
      `${E}]11;rgb:1e1e/1e1e/1e1e${E}\\`, // background colour
    ]) {
      expect(isReply(a), JSON.stringify(a)).toBe(true)
    }
  })

  it('passes every key a person presses', () => {
    for (const k of [
      'a',
      'echo hi\r',
      `${E}`, // Escape
      `${E}[A`, // up
      `${E}OA`, // up, application mode
      `${E}[1;5C`, // ctrl-right
      `${E}[3~`, // delete
      `${E}[M !!`, // a mouse click, X10
      `${E}[<0;10;5M`, // a mouse click, SGR
      `${E}[I`, // focus in
      `${E}[200~pasted${E}[201~`,
      '\u0003', // ctrl-c
    ]) {
      expect(isReply(k), JSON.stringify(k)).toBe(false)
    }
  })
})
