/**
 * Whether what a terminal emitted is its answer to a question the program
 * asked, rather than anything a person typed: device attributes, a cursor or
 * status report, a mode report, a window size, or a string reply (colours,
 * version, capabilities). Nobody types these by hand, and a guest's terminal
 * that forwarded them would type "[?1;2c" at the owner's prompt every time
 * it drew a replay.
 */
const ESC = '\u001b'
const ANSWERS = [
  // CSI ... c (DA), R (cursor), n (status), t (window), y (mode, DECRPM is $y)
  new RegExp(`^${ESC}\\[[?>=]?[\\d;]*\\$?[cRnty]$`),
  // DCS and OSC strings: XTVERSION, DECRQSS, colour queries answered.
  new RegExp(`^${ESC}[P\\]]`),
]

export function isReply(data: string): boolean {
  return ANSWERS.some((re) => re.test(data))
}
