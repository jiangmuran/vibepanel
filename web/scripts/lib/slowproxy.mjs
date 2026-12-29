// A TCP proxy that limits real bytes on the wire: rate in bytes/s, one-way delay in ms.
import net from 'node:net'
export function slowProxy(targetPort, { rate = 1.5e6 / 8, delay = 150 } = {}) {
  const pipe = (from, to) => {
    let busyUntil = Date.now()
    from.on('data', (chunk) => {
      from.pause()
      const now = Date.now()
      const start = Math.max(now, busyUntil)
      const xfer = (chunk.length / rate) * 1000
      busyUntil = start + xfer
      setTimeout(() => { if (!to.destroyed) to.write(chunk) }, busyUntil - now + delay)
      setTimeout(() => from.resume(), Math.max(0, busyUntil - now - 5))
    })
    from.on('end', () => setTimeout(() => to.end(), delay + 50))
    from.on('error', () => to.destroy())
  }
  const srv = net.createServer((c) => {
    const up = net.connect(targetPort, '127.0.0.1')
    pipe(c, up); pipe(up, c)
    up.on('error', () => c.destroy())
  })
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => res({ port: srv.address().port, close: () => srv.close() })))
}
