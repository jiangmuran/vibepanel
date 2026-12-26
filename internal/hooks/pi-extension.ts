// vibepanel session state reporter for pi and omp.
//
// One file for both: omp is a fork of pi and kept its extension API, so the
// same `pi.on(...)` events arrive in both, measured on pi 1.0.0 and omp
// 19.4.1 with every event logged. It is dropped into the agent's extensions
// directory (~/.pi/agent/extensions/ and ~/.omp/agent/extensions/), which both
// load from with no settings entry, the way opencode's plugin directory works.
//
// Written as JavaScript in a .ts file. pi loads extensions through jiti and
// omp through Bun; both take TypeScript and both take this, and nothing here
// may import pi's types, because omp does not ship them under that name.
//
// Safe to install globally: outside a vibepanel session the three environment
// variables below are absent and the factory registers nothing, so an agent
// started from an ordinary terminal is not merely unaffected, it is running
// nothing of ours.
//
// Never fail, never block, never print -- the same rule as report.sh. Every
// handler returns at once; sends are queued so that a working sent before a
// done cannot arrive after it, each with a two-second ceiling, and every error
// is swallowed.
//
// What the panel answers is given to the model, as report.sh prints it for
// Claude Code and Codex (internal/httpapi/hooktalk.go): the session's brief
// and word of new messages as a custom message, steered into a running turn
// or held for the next one, and a message handed over at a turn's end as a
// turn of its own. Each document says vibepanel_talker, which a panel that
// does not answer ignores.
import * as http from 'node:http'
import * as https from 'node:https'

const sessionID = process.env.VIBEPANEL_SESSION_ID
const token = process.env.VIBEPANEL_TOKEN
const base = process.env.VIBEPANEL_URL

// Bounded like report.sh's 256 KiB, and lower: what is sent is one message, and
// the panel keeps 16 KiB of it.
const maxText = 16 << 10

let queue = Promise.resolve()
let heard = () => {}

function send(state, doc) {
  const d = Object.assign({ vibepanel_talker: 'pi' }, doc)
  queue = queue.then(() => post(state, d)).then((body) => {
    if (body) heard(body)
  }).catch(() => {})
}

function post(state, doc) {
  return new Promise((resolve) => {
    try {
      // Appended, not resolved: new URL('/api/…', base) would drop a path
      // in VIBEPANEL_URL, and report.sh and the opencode plugin keep one.
      const u = new URL(base.replace(/\/+$/, '') + '/api/hook/state')
      u.searchParams.set('sessionId', sessionID)
      u.searchParams.set('state', state)
      const body = JSON.stringify(doc)
      const mod = u.protocol === 'https:' ? https : http
      const req = mod.request(u, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        // The destination is the panel on this machine, and when it serves
        // TLS its certificate names the public hostname, which the address in
        // VIBEPANEL_URL will not match. report.sh says --insecure for the same
        // reason. Scoped to this one request; the agent's own TLS is untouched.
        rejectUnauthorized: false,
        timeout: 2000,
      }, (res) => {
        // Kept only from a 200, and bounded: it is the panel's answer.
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c) => {
          if (res.statusCode === 200 && body.length < 64 << 10) body += c
        })
        res.on('end', () => resolve(body))
        res.on('error', () => resolve(''))
      })
      req.on('timeout', () => req.destroy())
      // An agent that exits right after a turn is not held open by a report
      // still on its way.
      req.on('socket', (s) => s.unref())
      req.on('error', () => resolve(''))
      req.on('close', () => resolve(''))
      req.end(body)
    } catch {
      resolve('')
    }
  })
}

function clip(s) {
  return typeof s === 'string' ? s.slice(0, maxText) : ''
}

// The text of the last assistant message in an agent_end's messages, which is
// what the panel's chat bridge passes on as the answer. Content is a string or
// a list of parts, of which only the text parts are words.
function lastAssistantText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'assistant') continue
    if (typeof m.content === 'string') return clip(m.content)
    if (Array.isArray(m.content)) {
      return clip(m.content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n'))
    }
    return ''
  }
  return ''
}

// The question omp's ask tool puts on the screen, if its arguments say. The
// shape has changed under us once already: omp 19.4.1 sent
// `questions: [{ question, options }]`, 19.4.10 sends `html` holding a form
// whose <legend> is the question. Anything else is no text, which costs the
// phone a sentence and not the state.
function askQuestion(args) {
  if (!args || typeof args !== 'object') return ''
  if (typeof args.question === 'string') return clip(args.question)
  if (Array.isArray(args.questions) && args.questions[0] && typeof args.questions[0].question === 'string') {
    return clip(args.questions[0].question)
  }
  if (typeof args.html === 'string') {
    const m = /<legend[^>]*>([\s\S]*?)<\/legend>/i.exec(args.html)
    if (m) return clip(m[1].replace(/<[^>]*>/g, '').trim())
  }
  return ''
}

// The documents are in Claude Code's hook vocabulary, because that is the one
// the panel reads (internal/hooks/payload.go): Stop with the last answer,
// UserPromptSubmit with the prompt, Notification for a question. The state
// itself travels in the query string, so a document the panel cannot read costs
// the message and never the state.
export default function vibepanel(pi) {
  if (!sessionID || !token || !base) return

  // Whether a turn is running: a dialog that closes goes back to it, or back
  // to the prompt.
  let inTurn = false
  let prompt = ''
  let answer = ''
  // pi ends a run with agent_end and then agent_settled, and between the two
  // it may retry, compact or continue; agent_settled is the one that means it
  // will not. omp has no agent_settled. So agent_end reports done after a beat
  // unless the runtime has shown it settles, in which case agent_settled does.
  let settles = false
  let pendingDone = null
  // Open dialogs: pi can stack them, and the session is waiting until the last
  // one closes.
  let dialogs = 0
  // What the panel said while no turn ran, for the next one; and whether the
  // turn now running is one the panel started, whose end is not answered
  // with another (stop_hook_active, as Claude Code and Codex send it).
  let held = ''
  let continued = false
  const say = (content, options) => {
    try {
      pi.sendMessage({ customType: 'vibepanel', content, display: true }, options)
    } catch {
      // A runtime without sendMessage hears nothing, and is no worse off.
    }
  }
  heard = (body) => {
    let doc
    try {
      doc = JSON.parse(body)
    } catch {
      return
    }
    if (!doc || typeof doc !== 'object') return
    if (doc.decision === 'block' && typeof doc.reason === 'string' && doc.reason) {
      continued = true
      say(doc.reason, { triggerTurn: true })
      return
    }
    const text = doc.hookSpecificOutput && doc.hookSpecificOutput.additionalContext
    if (typeof text !== 'string' || !text) return
    if (inTurn) say(text, { deliverAs: 'steer' })
    else held = held ? held + '\n\n' + text : text
  }

  const cancelDone = () => {
    if (pendingDone) clearTimeout(pendingDone)
    pendingDone = null
  }
  const done = () => {
    cancelDone()
    inTurn = false
    // A dialog cannot outlive the run that opened it; an ask cut short by
    // Escape may not say it ended.
    dialogs = 0
    send('done', { hook_event_name: 'Stop', last_assistant_message: answer, stop_hook_active: continued })
    continued = false
    answer = ''
  }
  const resume = () => {
    if (dialogs > 0) return
    if (inTurn) send('working', { hook_event_name: 'PostToolUse' })
    // Back at the prompt with no turn to end: the state, and no document. A
    // Stop here would carry an empty answer for the chat bridge to pass on.
    else send('done', {})
  }
  const on = (event, handler) => {
    try {
      pi.on(event, (ev) => {
        try {
          handler(ev || {})
        } catch {
          // Nothing here is worth interrupting an agent for.
        }
      })
    } catch {
      // An event this runtime does not have: omp has no agent_settled and no
      // ui_prompt_start, and an older pi may lack others.
    }
  }

  // Registered without on(): its answer is what puts the held words in
  // front of the turn, and on() drops answers.
  try {
    pi.on('before_agent_start', (ev) => {
      try {
        prompt = clip(ev && ev.prompt)
        if (!held) return undefined
        const content = held
        held = ''
        return { message: { customType: 'vibepanel', content, display: true } }
      } catch {
        return undefined
      }
    })
  } catch {
    // Every runtime this is written for has it.
  }
  on('session_start', () => {
    send('done', { hook_event_name: 'SessionStart' })
  })
  on('tool_execution_end', (ev) => {
    if (ev.toolName !== 'ask' && inTurn && dialogs === 0) send('working', { hook_event_name: 'PostToolUse' })
  })
  on('agent_start', () => {
    cancelDone()
    inTurn = true
    dialogs = 0
    send('working', { hook_event_name: 'UserPromptSubmit', prompt })
    prompt = ''
  })
  on('tool_execution_start', (ev) => {
    if (ev.toolName === 'ask') {
      dialogs++
      send('waiting', { hook_event_name: 'Notification', notification_type: 'agent_needs_input', message: askQuestion(ev.args) })
    }
  })
  on('tool_execution_end', (ev) => {
    if (ev.toolName === 'ask') {
      dialogs = Math.max(0, dialogs - 1)
      resume()
    }
  })
  on('ui_prompt_start', (ev) => {
    dialogs++
    send('waiting', { hook_event_name: 'Notification', notification_type: 'agent_needs_input', message: clip(ev.title) })
  })
  on('ui_prompt_end', () => {
    dialogs = Math.max(0, dialogs - 1)
    resume()
  })
  on('agent_end', (ev) => {
    answer = lastAssistantText(ev.messages) || answer
    if (settles) return
    cancelDone()
    pendingDone = setTimeout(done, 250)
    if (pendingDone.unref) pendingDone.unref()
  })
  on('agent_settled', () => {
    settles = true
    done()
  })
}
