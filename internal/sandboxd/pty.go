package sandboxd

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
)

// PTYSession is an interactive terminal. It outlives WebSocket connections,
// so a client can disconnect and reattach (scrollback is replayed).
type PTYSession struct {
	ID        string    `json:"id"`
	Cmd       string    `json:"cmd"`
	PID       int       `json:"pid"`
	Cols      uint16    `json:"cols"`
	Rows      uint16    `json:"rows"`
	StartedAt time.Time `json:"started_at"`
	Exited    bool      `json:"exited"`
	Clients   int       `json:"clients"`

	mu   sync.Mutex
	f    *os.File
	cmd  *exec.Cmd
	out  *OutputBuffer
	done chan struct{}
}

func (p *PTYSession) info() PTYSession {
	p.mu.Lock()
	defer p.mu.Unlock()
	return PTYSession{ID: p.ID, Cmd: p.Cmd, PID: p.PID, Cols: p.Cols, Rows: p.Rows,
		StartedAt: p.StartedAt, Exited: p.Exited, Clients: p.Clients}
}

func (p *PTYSession) resize(cols, rows uint16) {
	if cols == 0 || rows == 0 {
		return
	}
	p.mu.Lock()
	p.Cols, p.Rows = cols, rows
	p.mu.Unlock()
	_ = pty.Setsize(p.f, &pty.Winsize{Cols: cols, Rows: rows})
}

func (p *PTYSession) close() {
	if p.cmd.Process != nil {
		_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGHUP)
	}
	select {
	case <-p.done:
	case <-time.After(3 * time.Second):
		if p.cmd.Process != nil {
			_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
		}
	}
}

// PTYManager owns terminal sessions.
type PTYManager struct {
	shell, cwd string
	mu         sync.Mutex
	next       int
	sessions   map[string]*PTYSession
}

func NewPTYManager(shell, cwd string) *PTYManager {
	return &PTYManager{shell: shell, cwd: cwd, sessions: map[string]*PTYSession{}}
}

// Open starts a new terminal running cmd (default: login shell).
func (m *PTYManager) Open(cmdline, cwd string, cols, rows uint16, env map[string]string) (*PTYSession, error) {
	var cmd *exec.Cmd
	if cmdline == "" {
		cmd = exec.Command(m.shell, "-l")
		cmdline = m.shell
	} else {
		cmd = exec.Command(m.shell, "-lc", cmdline)
	}
	cmd.Dir = cwd
	if cmd.Dir == "" {
		cmd.Dir = m.cwd
	}
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	for k, v := range env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	if cols == 0 {
		cols = 120
	}
	if rows == 0 {
		rows = 32
	}
	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: cols, Rows: rows})
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	m.next++
	s := &PTYSession{
		ID: "t" + strconv.Itoa(m.next), Cmd: cmdline, PID: cmd.Process.Pid, Cols: cols, Rows: rows,
		StartedAt: time.Now(), f: f, cmd: cmd, out: NewOutputBuffer(256 << 10), done: make(chan struct{}),
	}
	m.sessions[s.ID] = s
	m.mu.Unlock()

	go func() {
		buf := make([]byte, 32<<10)
		for {
			n, err := f.Read(buf)
			if n > 0 {
				s.out.Write("stdout", buf[:n])
			}
			if err != nil {
				break
			}
		}
		_ = cmd.Wait()
		_ = f.Close()
		s.mu.Lock()
		s.Exited = true
		s.mu.Unlock()
		s.out.Close()
		close(s.done)
		// Keep exited sessions briefly so a reconnecting client sees the end.
		time.AfterFunc(time.Minute, func() {
			m.mu.Lock()
			delete(m.sessions, s.ID)
			m.mu.Unlock()
		})
	}()
	return s, nil
}

func (m *PTYManager) Get(id string) (*PTYSession, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[id]
	return s, ok
}

func (m *PTYManager) List() []PTYSession {
	m.mu.Lock()
	ss := make([]*PTYSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		ss = append(ss, s)
	}
	m.mu.Unlock()
	out := make([]PTYSession, 0, len(ss))
	for _, s := range ss {
		out = append(out, s.info())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt.Before(out[j].StartedAt) })
	return out
}

func (m *PTYManager) Close(id string) bool {
	s, ok := m.Get(id)
	if ok {
		s.close()
	}
	return ok
}

func (m *PTYManager) CloseAll() {
	m.mu.Lock()
	ids := make([]string, 0, len(m.sessions))
	for id := range m.sessions {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.Close(id)
	}
}

// ptyControl is a JSON text frame sent by the client.
type ptyControl struct {
	Type string `json:"type"` // resize | input
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
	Data string `json:"data,omitempty"`
}

// GET /pty?session=<id>  or  /pty?cmd=&cwd=&cols=&rows=   (WebSocket)
//
// Protocol (compatible with xterm.js attach addons):
//   - server -> client: first a text frame {"type":"session","id":...},
//     then binary frames with terminal output; on exit a text frame
//     {"type":"exit"}.
//   - client -> server: binary frames are keyboard input; text frames are
//     JSON control messages {"type":"resize","cols":..,"rows":..} or
//     {"type":"input","data":"..."}.
func (s *Server) handlePTYAttach(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var sess *PTYSession
	if id := q.Get("session"); id != "" {
		var ok bool
		if sess, ok = s.ptys.Get(id); !ok {
			writeError(w, http.StatusNotFound, errors.New("no such terminal session"))
			return
		}
	} else {
		cols, _ := strconv.Atoi(q.Get("cols"))
		rows, _ := strconv.Atoi(q.Get("rows"))
		cwd := q.Get("cwd")
		if cwd != "" {
			var err error
			if cwd, err = s.resolve(cwd); err != nil {
				writeError(w, http.StatusBadRequest, err)
				return
			}
		}
		var err error
		sess, err = s.ptys.Open(q.Get("cmd"), cwd, uint16(cols), uint16(rows), nil)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	sess.mu.Lock()
	sess.Clients++
	sess.mu.Unlock()
	defer func() {
		sess.mu.Lock()
		sess.Clients--
		sess.mu.Unlock()
	}()

	var wmu sync.Mutex
	write := func(mt int, b []byte) error {
		wmu.Lock()
		defer wmu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return conn.WriteMessage(mt, b)
	}
	hello, _ := json.Marshal(map[string]any{"type": "session", "id": sess.ID})
	if err := write(websocket.TextMessage, hello); err != nil {
		return
	}

	stop := make(chan struct{})
	go func() { // output pump, starting with the retained scrollback
		defer close(stop)
		var from int64
		for {
			chunks, notify, closed := sess.out.Since(from)
			for _, c := range chunks {
				if err := write(websocket.BinaryMessage, []byte(c.Data)); err != nil {
					return
				}
				from = c.Offset + int64(len(c.Data))
			}
			if closed {
				_ = write(websocket.TextMessage, []byte(`{"type":"exit"}`))
				return
			}
			select {
			case <-notify:
			case <-r.Context().Done():
				return
			}
		}
	}()

	for { // input pump
		mt, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		switch mt {
		case websocket.BinaryMessage:
			_, _ = sess.f.Write(data)
		case websocket.TextMessage:
			var c ptyControl
			if json.Unmarshal(data, &c) != nil {
				_, _ = sess.f.Write(data) // plain text is input too
				continue
			}
			switch c.Type {
			case "resize":
				sess.resize(c.Cols, c.Rows)
			case "input":
				_, _ = sess.f.Write([]byte(c.Data))
			}
		}
		select {
		case <-stop:
			return
		default:
		}
	}
}

func (s *Server) handlePTYList(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"sessions": s.ptys.List()})
}

func (s *Server) handlePTYClose(w http.ResponseWriter, r *http.Request) {
	if !s.ptys.Close(r.PathValue("id")) {
		writeError(w, http.StatusNotFound, errors.New("no such terminal session"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"closed": r.PathValue("id")})
}
