package sandboxd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

// CommandSpec describes what to run. Either Cmd (run through the shell,
// e.g. "npm run dev") or Args (exec directly) must be set.
type CommandSpec struct {
	Cmd       string            `json:"cmd,omitempty"`
	Args      []string          `json:"args,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	TimeoutMS int               `json:"timeout_ms,omitempty"`
	Stdin     string            `json:"stdin,omitempty"`
	// Name is an optional label for background processes, e.g. "dev-server".
	Name string `json:"name,omitempty"`
}

func (c CommandSpec) build(ctx context.Context, shell, defaultCwd string) (*exec.Cmd, error) {
	var cmd *exec.Cmd
	switch {
	case len(c.Args) > 0:
		cmd = exec.CommandContext(ctx, c.Args[0], c.Args[1:]...)
	case c.Cmd != "":
		// -l loads the login profile so PATH matches an interactive shell.
		cmd = exec.CommandContext(ctx, shell, "-lc", c.Cmd)
	default:
		return nil, errors.New("cmd or args is required")
	}
	cmd.Dir = c.Cwd
	if cmd.Dir == "" {
		cmd.Dir = defaultCwd
	}
	cmd.Env = os.Environ()
	for k, v := range c.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	// Own process group, so kill reaches children (npm -> node -> vite ...).
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return killGroup(cmd, syscall.SIGKILL) }
	cmd.WaitDelay = 2 * time.Second
	return cmd, nil
}

func killGroup(cmd *exec.Cmd, sig syscall.Signal) error {
	if cmd.Process == nil {
		return nil
	}
	if err := syscall.Kill(-cmd.Process.Pid, sig); err != nil && !errors.Is(err, syscall.ESRCH) {
		return cmd.Process.Signal(sig)
	}
	return nil
}

// ---- output buffer with followers ----

// OutputBuffer keeps the last `limit` bytes of output as tagged chunks and
// lets readers follow new output.
type OutputBuffer struct {
	mu      sync.Mutex
	chunks  []Chunk
	size    int
	limit   int
	dropped int64 // bytes dropped from the front
	offset  int64 // total bytes ever written
	closed  bool
	notify  chan struct{}
	// pending holds, per stream, the bytes of a UTF-8 character cut off at
	// the end of the last write, so a chunk never splits a character (JSON
	// would turn the halves into U+FFFD).
	pending map[string][]byte
}

// Chunk is one piece of output.
type Chunk struct {
	Stream string `json:"stream"` // stdout | stderr
	Data   string `json:"data"`
	Offset int64  `json:"offset"` // byte offset of Data in the whole stream
}

func NewOutputBuffer(limit int) *OutputBuffer {
	return &OutputBuffer{limit: limit, notify: make(chan struct{})}
}

func (b *OutputBuffer) Write(stream string, p []byte) {
	if len(p) == 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if held := b.pending[stream]; len(held) > 0 {
		p = append(append([]byte(nil), held...), p...)
		delete(b.pending, stream)
	}
	if cut := incompleteUTF8Tail(p); cut > 0 {
		if b.pending == nil {
			b.pending = map[string][]byte{}
		}
		b.pending[stream] = append([]byte(nil), p[len(p)-cut:]...)
		p = p[:len(p)-cut]
		if len(p) == 0 {
			return
		}
	}
	b.append(stream, p)
}

// incompleteUTF8Tail returns how many bytes at the end of p are the start of
// a UTF-8 character whose remaining bytes have not arrived yet.
func incompleteUTF8Tail(p []byte) int {
	for i := 1; i <= utf8.UTFMax-1 && i <= len(p); i++ {
		c := p[len(p)-i]
		if c < 0x80 {
			return 0 // ASCII: nothing pending
		}
		if c >= 0xC0 { // leading byte
			if utf8.FullRune(p[len(p)-i:]) {
				return 0
			}
			return i
		}
	}
	return 0
}

// append adds p as a chunk; the caller holds b.mu.
func (b *OutputBuffer) append(stream string, p []byte) {
	b.chunks = append(b.chunks, Chunk{Stream: stream, Data: string(p), Offset: b.offset})
	b.offset += int64(len(p))
	b.size += len(p)
	for b.size > b.limit && len(b.chunks) > 1 {
		b.size -= len(b.chunks[0].Data)
		b.dropped += int64(len(b.chunks[0].Data))
		b.chunks = b.chunks[1:]
	}
	close(b.notify)
	b.notify = make(chan struct{})
}

func (b *OutputBuffer) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.closed {
		for _, stream := range []string{"stdout", "stderr"} {
			if held := b.pending[stream]; len(held) > 0 {
				b.append(stream, held) // flush a truncated character as is
			}
		}
		b.pending = nil
		b.closed = true
		close(b.notify)
	}
}

// Since returns chunks starting at byte offset `from`, a channel closed on
// the next write, and whether the buffer is closed.
func (b *OutputBuffer) Since(from int64) ([]Chunk, <-chan struct{}, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []Chunk
	for _, c := range b.chunks {
		end := c.Offset + int64(len(c.Data))
		if end <= from {
			continue
		}
		if c.Offset < from {
			c.Data = c.Data[from-c.Offset:]
			c.Offset = from
		}
		out = append(out, c)
	}
	return out, b.notify, b.closed
}

type streamWriter struct {
	buf    *OutputBuffer
	stream string
}

func (w streamWriter) Write(p []byte) (int, error) {
	w.buf.Write(w.stream, p)
	return len(p), nil
}

// ---- background processes ----

// ProcessInfo describes a background process started with /process/start.
type ProcessInfo struct {
	ID        string      `json:"id"`
	Name      string      `json:"name,omitempty"`
	PID       int         `json:"pid"`
	Spec      CommandSpec `json:"spec"`
	Status    string      `json:"status"` // running | exited
	ExitCode  *int        `json:"exit_code,omitempty"`
	StartedAt time.Time   `json:"started_at"`
	EndedAt   *time.Time  `json:"ended_at,omitempty"`
}

// Process is a running or finished background process.
type Process struct {
	ID    string
	Name  string
	info  ProcessInfo
	cmd   *exec.Cmd
	stdin io.WriteCloser
	out   *OutputBuffer
	done  chan struct{}
	mu    sync.Mutex
}

func (p *Process) snapshot() ProcessInfo {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.info
}

// ProcessManager owns background processes.
type ProcessManager struct {
	shell, cwd string
	mu         sync.Mutex
	next       int
	procs      map[string]*Process
}

func NewProcessManager(shell, cwd string) *ProcessManager {
	return &ProcessManager{shell: shell, cwd: cwd, procs: map[string]*Process{}}
}

// Start launches a background process. Its lifetime is not tied to any
// request; the timeout, if set, still applies.
func (m *ProcessManager) Start(spec CommandSpec) (*Process, error) {
	ctx := context.Background()
	cancel := context.CancelFunc(func() {})
	if spec.TimeoutMS > 0 {
		ctx, cancel = context.WithTimeout(ctx, time.Duration(spec.TimeoutMS)*time.Millisecond)
	}
	cmd, err := spec.build(ctx, m.shell, m.cwd)
	if err != nil {
		cancel()
		return nil, err
	}
	out := NewOutputBuffer(1 << 20)
	cmd.Stdout = streamWriter{out, "stdout"}
	cmd.Stderr = streamWriter{out, "stderr"}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		cancel()
		return nil, err
	}
	m.mu.Lock()
	m.next++
	id := "p" + strconv.Itoa(m.next)
	p := &Process{
		ID: id, Name: spec.Name, cmd: cmd, stdin: stdin, out: out, done: make(chan struct{}),
		info: ProcessInfo{ID: id, Name: spec.Name, PID: cmd.Process.Pid, Spec: spec, Status: "running", StartedAt: time.Now()},
	}
	m.procs[p.ID] = p
	m.mu.Unlock()
	if spec.Stdin != "" {
		_, _ = io.WriteString(stdin, spec.Stdin)
	}

	go func() {
		defer cancel()
		err := cmd.Wait()
		code := exitCode(err)
		now := time.Now()
		p.mu.Lock()
		p.info.Status = "exited"
		p.info.ExitCode = &code
		p.info.EndedAt = &now
		p.mu.Unlock()
		out.Close()
		close(p.done)
	}()
	return p, nil
}

// Get finds a process by ID or by name (latest match).
func (m *ProcessManager) Get(idOrName string) (*Process, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if p, ok := m.procs[idOrName]; ok {
		return p, true
	}
	var found *Process
	for _, p := range m.procs {
		if p.Name == idOrName && (found == nil || p.info.StartedAt.After(found.info.StartedAt)) {
			found = p
		}
	}
	return found, found != nil
}

func (m *ProcessManager) List() []ProcessInfo {
	m.mu.Lock()
	ps := make([]*Process, 0, len(m.procs))
	for _, p := range m.procs {
		ps = append(ps, p)
	}
	m.mu.Unlock()
	out := make([]ProcessInfo, 0, len(ps))
	for _, p := range ps {
		out = append(out, p.snapshot())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt.Before(out[j].StartedAt) })
	return out
}

// Kill sends sig to the process group and waits up to 5s for exit,
// escalating to SIGKILL.
func (m *ProcessManager) Kill(p *Process, sig syscall.Signal) {
	_ = killGroup(p.cmd, sig)
	select {
	case <-p.done:
	case <-time.After(5 * time.Second):
		_ = killGroup(p.cmd, syscall.SIGKILL)
		<-p.done
	}
}

func (m *ProcessManager) KillAll() {
	m.mu.Lock()
	ps := make([]*Process, 0, len(m.procs))
	for _, p := range m.procs {
		ps = append(ps, p)
	}
	m.mu.Unlock()
	var wg sync.WaitGroup
	for _, p := range ps {
		if p.snapshot().Status == "running" {
			wg.Add(1)
			go func() { defer wg.Done(); m.Kill(p, syscall.SIGTERM) }()
		}
	}
	wg.Wait()
}

// ---- one-shot commands ----

// RunResult is the result of /process/run.
type RunResult struct {
	ExitCode   int    `json:"exit_code"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	DurationMS int64  `json:"duration_ms"`
	TimedOut   bool   `json:"timed_out"`
	Truncated  bool   `json:"truncated,omitempty"`
}

const maxRunOutput = 4 << 20

type cappedBuffer struct {
	bytes.Buffer
	truncated bool
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if room := maxRunOutput - c.Len(); room < len(p) {
		c.truncated = true
		if room > 0 {
			c.Buffer.Write(p[:room])
		}
		return len(p), nil
	}
	return c.Buffer.Write(p)
}

// Run executes a command to completion. If onChunk is non-nil, output is
// also streamed to it as it arrives.
func (m *ProcessManager) Run(ctx context.Context, spec CommandSpec, onChunk func(Chunk)) (RunResult, error) {
	timeout := 10 * time.Minute
	if spec.TimeoutMS > 0 {
		timeout = time.Duration(spec.TimeoutMS) * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd, err := spec.build(ctx, m.shell, m.cwd)
	if err != nil {
		return RunResult{}, err
	}
	var stdout, stderr cappedBuffer
	if onChunk != nil {
		var mu sync.Mutex
		var off [2]int64
		tee := func(i int, name string, buf *cappedBuffer) io.Writer {
			return writerFunc(func(p []byte) (int, error) {
				buf.Write(p)
				mu.Lock()
				onChunk(Chunk{Stream: name, Data: string(p), Offset: off[i]})
				off[i] += int64(len(p))
				mu.Unlock()
				return len(p), nil
			})
		}
		cmd.Stdout = tee(0, "stdout", &stdout)
		cmd.Stderr = tee(1, "stderr", &stderr)
	} else {
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
	}
	if spec.Stdin != "" {
		cmd.Stdin = bytes.NewBufferString(spec.Stdin)
	}
	start := time.Now()
	runErr := cmd.Run()
	res := RunResult{
		ExitCode:   exitCode(runErr),
		Stdout:     stdout.String(),
		Stderr:     stderr.String(),
		DurationMS: time.Since(start).Milliseconds(),
		TimedOut:   errors.Is(ctx.Err(), context.DeadlineExceeded),
		Truncated:  stdout.truncated || stderr.truncated,
	}
	var exitErr *exec.ExitError
	if runErr != nil && !errors.As(runErr, &exitErr) && !res.TimedOut && ctx.Err() == nil {
		// Could not start at all (e.g. bad cwd).
		return res, fmt.Errorf("start: %w", runErr)
	}
	return res, nil
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

func exitCode(err error) int {
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			return 128 + int(ws.Signal())
		}
		return exitErr.ExitCode()
	}
	return -1
}
