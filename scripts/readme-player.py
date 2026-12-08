"""Plays a recorded Claude Code screen in a pane, for web/scripts/readme-shots.mjs.

    python3 -I scripts/readme-player.py docs/images/capture THEME_FILE

Shows the recording (scripts/readme-capture.sh) that matches the pane's width
and the theme named in THEME_FILE, and shows it again whenever either changes.
A program rather than a shell loop: a shell in the foreground between two
sleeps is what the state machine calls a session back at its prompt, and the
session on screen turned into a green check.
"""
import glob
import os
import sys
import time

cap, theme_file = sys.argv[1], sys.argv[2]
widths = sorted(int(p.rsplit('-', 1)[1][:-len('.ansi')]) for p in glob.glob(cap + '/light-*.ansi'))
last = None
sys.stdout.write('\x1b[?25l')
while True:
    try:
        with open(theme_file) as f:
            theme = f.read().strip() or 'light'
    except OSError:
        theme = 'light'
    cols, rows = os.get_terminal_size(1)
    if (theme, cols, rows) != last:
        last = (theme, cols, rows)
        if cols in widths:
            with open('%s/%s-%d.ansi' % (cap, theme, cols)) as f:
                lines = f.read().split('\n')
            while lines and not lines[-1].strip():
                lines.pop()
            body = '\r\n'.join(lines[-rows:])
        else:
            body = 'no recording at %d columns' % cols
        sys.stdout.write('\x1b[0m\x1b[H\x1b[2J\x1b[3J' + body + '\x1b[0m')
        sys.stdout.flush()
    time.sleep(0.25)
