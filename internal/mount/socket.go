package mount

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net"
	"os"
	"sync"
	"time"
)

// hello is mountd's first line on the socket.
type hello struct {
	ID     string `json:"id"`
	Secret string `json:"secret"`
}

// control is a line from the panel to mountd that is not an answer.
type control struct {
	End bool `json:"end"`
}

// line is what mountd reads: an answer or a control line.
type line struct {
	Response
	End bool `json:"end,omitempty"`
}

// Serve listens on a unix socket for mountd connections. secretOf returns
// the secret a mount's mountd was started with, "" for a mount it does
// not know. The socket is 0600 in a 0700 directory: the same Unix user
// can reach it, which is the package comment's point about where the
// trust line is.
func (b *Broker) Serve(ctx context.Context, path string, secretOf func(id string) string) error {
	_ = os.Remove(path)
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	_ = os.Chmod(path, 0o600)
	go func() {
		<-ctx.Done()
		l.Close()
	}()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go b.serveConn(ctx, c, secretOf)
		}
	}()
	return nil
}

func (b *Broker) serveConn(ctx context.Context, c net.Conn, secretOf func(string) string) {
	defer c.Close()
	r := bufio.NewReaderSize(c, 4<<20)
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	raw, err := r.ReadBytes('\n')
	if err != nil {
		return
	}
	var h hello
	if json.Unmarshal(raw, &h) != nil || h.ID == "" {
		return
	}
	want := secretOf(h.ID)
	if want == "" || subtle.ConstantTimeCompare([]byte(want), []byte(h.Secret)) != 1 {
		_ = json.NewEncoder(c).Encode(control{End: true})
		return
	}
	_ = c.SetReadDeadline(time.Time{})
	var wmu sync.Mutex
	send := func(v any) error {
		wmu.Lock()
		defer wmu.Unlock()
		_ = c.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return json.NewEncoder(c).Encode(v)
	}
	done := make(chan struct{})
	var once sync.Once
	b.SetEnder(h.ID, func() {
		once.Do(func() {
			_ = send(control{End: true})
			close(done)
		})
	})
	if st, ok := b.Get(h.ID); !ok || st.State == Ended {
		_ = send(control{End: true})
		return
	}
	defer b.MountdUp(h.ID)()
	reqs := make(chan Request, 64)
	go func() {
		defer close(reqs)
		for {
			raw, err := r.ReadBytes('\n')
			if err != nil {
				return
			}
			var req Request
			if json.Unmarshal(raw, &req) == nil {
				select {
				case reqs <- req:
				case <-done:
					return
				}
			}
		}
	}()
	var wg sync.WaitGroup
	defer wg.Wait()
	for {
		select {
		case <-ctx.Done():
			return
		case <-done:
			return
		case req, ok := <-reqs:
			if !ok {
				return
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				_ = send(b.Do(ctx, h.ID, req))
			}()
		}
	}
}

// Client is mountd's side of the socket: it keeps a connection to the
// panel, through restarts, and answers EIO at once while there is none.
type Client struct {
	path, id, secret string

	mu      sync.Mutex
	conn    net.Conn
	pending map[uint64]chan Response
	next    uint64
	ended   chan struct{}
	endOnce sync.Once
}

// ErrEnded is the panel saying this mount is over.
var ErrEnded = errors.New("mount: ended by the panel")

// Dial makes a client; Run keeps it connected.
func Dial(path, id, secret string) *Client {
	return &Client{path: path, id: id, secret: secret, pending: map[uint64]chan Response{}, ended: make(chan struct{})}
}

// Ended is closed when the panel ends the mount.
func (c *Client) Ended() <-chan struct{} { return c.ended }

// Run connects and reconnects until ctx is done or the panel ends the
// mount.
func (c *Client) Run(ctx context.Context) {
	backoff := 200 * time.Millisecond
	for {
		if err := c.once(ctx); errors.Is(err, ErrEnded) {
			c.endOnce.Do(func() { close(c.ended) })
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 5*time.Second {
			backoff *= 2
		}
	}
}

func (c *Client) once(ctx context.Context) error {
	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", c.path)
	if err != nil {
		return err
	}
	if err := json.NewEncoder(conn).Encode(hello{ID: c.id, Secret: c.secret}); err != nil {
		conn.Close()
		return err
	}
	c.mu.Lock()
	c.conn = conn
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.conn = nil
		for id, ch := range c.pending {
			ch <- Response{ID: id, Err: "EIO"}
			delete(c.pending, id)
		}
		c.mu.Unlock()
		conn.Close()
	}()
	r := bufio.NewReaderSize(conn, 4<<20)
	for {
		raw, err := r.ReadBytes('\n')
		if err != nil {
			return err
		}
		var l line
		if json.Unmarshal(raw, &l) != nil {
			continue
		}
		if l.End {
			return ErrEnded
		}
		c.mu.Lock()
		if ch, ok := c.pending[l.ID]; ok {
			delete(c.pending, l.ID)
			ch <- l.Response
		}
		c.mu.Unlock()
	}
}

// Do sends one request and waits for its answer.
func (c *Client) Do(ctx context.Context, req Request) Response {
	c.mu.Lock()
	conn := c.conn
	if conn == nil {
		c.mu.Unlock()
		return Response{Err: "EIO"}
	}
	c.next++
	req.ID = c.next
	ch := make(chan Response, 1)
	c.pending[req.ID] = ch
	b, _ := json.Marshal(req)
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, err := conn.Write(append(b, '\n'))
	c.mu.Unlock()
	if err != nil {
		c.mu.Lock()
		delete(c.pending, req.ID)
		c.mu.Unlock()
		return Response{Err: "EIO"}
	}
	select {
	case r := <-ch:
		return r
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.pending, req.ID)
		c.mu.Unlock()
		return Response{Err: "EIO"}
	case <-time.After(30 * time.Second):
		c.mu.Lock()
		delete(c.pending, req.ID)
		c.mu.Unlock()
		return Response{Err: "EIO"}
	}
}
