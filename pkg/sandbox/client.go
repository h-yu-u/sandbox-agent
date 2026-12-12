// Package sandbox is the Go client for sandbox-agent.
//
// A Client talks to the control plane (org API key). A Sandbox talks to one
// sandbox, either through the gateway with an access token (refreshed
// automatically when it came from a Client) or straight to sandboxd with its
// token (Connect).
package sandbox

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// APIError is a non-2xx response.
type APIError struct {
	Status  int
	Message string
}

func (e *APIError) Error() string { return fmt.Sprintf("sandbox api: %d %s", e.Status, e.Message) }

// IsNotFound reports whether err is a 404.
func IsNotFound(err error) bool {
	var ae *APIError
	return errors.As(err, &ae) && ae.Status == http.StatusNotFound
}

// Client calls the control plane.
type Client struct {
	BaseURL string // e.g. http://localhost:8000
	APIKey  string // sk_...
	HTTP    *http.Client
}

func NewClient(baseURL, apiKey string) *Client {
	return &Client{BaseURL: strings.TrimRight(baseURL, "/"), APIKey: apiKey, HTTP: DefaultHTTPClient}
}

// CreateOptions are all optional.
type CreateOptions struct {
	Template    string            `json:"template,omitempty"`
	Image       string            `json:"image,omitempty"`
	Runtime     string            `json:"runtime,omitempty"`
	MemoryMB    int               `json:"memory_mb,omitempty"`
	CPUs        float64           `json:"cpus,omitempty"`
	IdleTimeout int               `json:"idle_timeout_s,omitempty"`
	OnIdle      string            `json:"on_idle,omitempty"` // pause | delete
	Env         map[string]string `json:"env,omitempty"`
	Metadata    map[string]string `json:"metadata,omitempty"`
}

// URLs are a sandbox's gateway URLs (with the access token where needed).
type URLs struct {
	API     string `json:"api"`
	VNC     string `json:"vnc"`
	IDE     string `json:"ide"`
	Preview string `json:"preview"` // contains {port}
	CDP     string `json:"cdp"`
}

// Info describes a sandbox as the control plane sees it.
type Info struct {
	ID                   string            `json:"id"`
	OrgID                string            `json:"org_id"`
	Node                 string            `json:"node,omitempty"`
	Template             string            `json:"template,omitempty"`
	Image                string            `json:"image"`
	Runtime              string            `json:"runtime"`
	MemoryMB             int               `json:"memory_mb"`
	CPUs                 float64           `json:"cpus"`
	State                string            `json:"state"`
	Error                string            `json:"error,omitempty"`
	IdleTimeout          int               `json:"idle_timeout_s"`
	OnIdle               string            `json:"on_idle"`
	Metadata             map[string]string `json:"metadata,omitempty"`
	CreatedAt            time.Time         `json:"created_at"`
	LastActive           time.Time         `json:"last_active"`
	AccessToken          string            `json:"access_token,omitempty"`
	AccessTokenExpiresAt *time.Time        `json:"access_token_expires_at,omitempty"`
	URLs                 *URLs             `json:"urls,omitempty"`
}

func (c *Client) do(ctx context.Context, method, path string, in, out any) error {
	return doJSON(ctx, c.HTTP, method, c.BaseURL+path, "Bearer "+c.APIKey, in, out)
}

// Create starts a sandbox and returns a handle to it.
func (c *Client) Create(ctx context.Context, opts CreateOptions) (*Sandbox, error) {
	var info Info
	if err := c.do(ctx, "POST", "/v1/sandboxes", opts, &info); err != nil {
		return nil, err
	}
	return c.handle(info), nil
}

// Get returns a handle to an existing sandbox.
func (c *Client) Get(ctx context.Context, id string) (*Sandbox, error) {
	var info Info
	if err := c.do(ctx, "GET", "/v1/sandboxes/"+url.PathEscape(id), nil, &info); err != nil {
		return nil, err
	}
	sb := c.handle(info)
	if err := sb.refreshToken(ctx); err != nil {
		return nil, err
	}
	return sb, nil
}

func (c *Client) List(ctx context.Context) ([]Info, error) {
	var out struct {
		Sandboxes []Info `json:"sandboxes"`
	}
	err := c.do(ctx, "GET", "/v1/sandboxes", nil, &out)
	return out.Sandboxes, err
}

func (c *Client) Delete(ctx context.Context, id string) error {
	return c.do(ctx, "DELETE", "/v1/sandboxes/"+url.PathEscape(id), nil, nil)
}

func (c *Client) handle(info Info) *Sandbox {
	sb := &Sandbox{ID: info.ID, Info: info, http: c.HTTP, client: c}
	if info.URLs != nil {
		sb.apiURL = info.URLs.API
		sb.urls = *info.URLs
	}
	sb.token = info.AccessToken
	if info.AccessTokenExpiresAt != nil {
		sb.expires = *info.AccessTokenExpiresAt
	}
	return sb
}

// Sandbox is a handle to one sandbox's API.
type Sandbox struct {
	ID   string
	Info Info

	http   *http.Client
	client *Client // nil when connected directly

	mu      sync.Mutex
	apiURL  string
	token   string
	expires time.Time
	urls    URLs
}

// Connect returns a handle that talks to a sandbox API directly: sandboxd
// (or the single-host manager's /v1/sandboxes/{id}/api) with its token, or a
// gateway URL with an access token. The token is never refreshed.
func Connect(apiURL, token string) *Sandbox {
	return &Sandbox{apiURL: strings.TrimRight(apiURL, "/"), token: token, http: DefaultHTTPClient}
}

func (s *Sandbox) refreshToken(ctx context.Context) error {
	var out struct {
		AccessToken string    `json:"access_token"`
		ExpiresAt   time.Time `json:"expires_at"`
		URLs        URLs      `json:"urls"`
	}
	if err := s.client.do(ctx, "POST", "/v1/sandboxes/"+url.PathEscape(s.ID)+"/access-token", map[string]any{}, &out); err != nil {
		return err
	}
	s.mu.Lock()
	s.token, s.expires, s.urls, s.apiURL = out.AccessToken, out.ExpiresAt, out.URLs, out.URLs.API
	s.mu.Unlock()
	return nil
}

// auth returns the API base URL and the Authorization header value.
func (s *Sandbox) auth(ctx context.Context) (string, string, error) {
	s.mu.Lock()
	stale := s.client != nil && (s.token == "" || (!s.expires.IsZero() && time.Until(s.expires) < 2*time.Minute))
	s.mu.Unlock()
	if stale {
		if err := s.refreshToken(ctx); err != nil {
			return "", "", err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.apiURL, "Bearer " + s.token, nil
}

// URLs returns the sandbox's gateway URLs (platform handles only).
func (s *Sandbox) URLs(ctx context.Context) (URLs, error) {
	if _, _, err := s.auth(ctx); err != nil {
		return URLs{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.urls, nil
}

// PreviewURL returns the shareable URL of a port (platform handles), or the
// sandboxd /proxy/{port}/ URL (direct handles).
func (s *Sandbox) PreviewURL(ctx context.Context, port int) (string, error) {
	u, err := s.URLs(ctx)
	if err != nil {
		return "", err
	}
	if u.Preview != "" {
		return strings.ReplaceAll(u.Preview, "{port}", fmt.Sprint(port)), nil
	}
	base, tok, _ := s.auth(ctx)
	return fmt.Sprintf("%s/proxy/%d/?token=%s", base, port, url.QueryEscape(strings.TrimPrefix(tok, "Bearer "))), nil
}

func (s *Sandbox) do(ctx context.Context, method, path string, in, out any) error {
	base, auth, err := s.auth(ctx)
	if err != nil {
		return err
	}
	return doJSON(ctx, s.http, method, base+path, auth, in, out)
}

func (s *Sandbox) raw(ctx context.Context, method, path string, body io.Reader) (*http.Response, error) {
	base, auth, err := s.auth(ctx)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, base+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", auth)
	resp, err := s.http.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 {
		defer resp.Body.Close()
		return nil, readAPIError(resp)
	}
	return resp, nil
}

// Lifecycle (platform handles only).

func (s *Sandbox) control(ctx context.Context, action string) error {
	if s.client == nil {
		return errors.New("sandbox: lifecycle calls need a platform client")
	}
	return s.client.do(ctx, "POST", "/v1/sandboxes/"+url.PathEscape(s.ID)+"/"+action, map[string]any{}, nil)
}

func (s *Sandbox) Pause(ctx context.Context) error     { return s.control(ctx, "pause") }
func (s *Sandbox) Resume(ctx context.Context) error    { return s.control(ctx, "resume") }
func (s *Sandbox) Keepalive(ctx context.Context) error { return s.control(ctx, "keepalive") }
func (s *Sandbox) Kill(ctx context.Context) error {
	if s.client == nil {
		return errors.New("sandbox: lifecycle calls need a platform client")
	}
	return s.client.Delete(ctx, s.ID)
}

// ---- files ----

type FileInfo struct {
	Name    string    `json:"name"`
	Path    string    `json:"path"`
	Type    string    `json:"type"`
	Size    int64     `json:"size"`
	Mode    string    `json:"mode"`
	ModTime time.Time `json:"mod_time"`
}

func (s *Sandbox) ReadFile(ctx context.Context, path string) ([]byte, error) {
	resp, err := s.raw(ctx, "GET", "/files/read?path="+url.QueryEscape(path), nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return io.ReadAll(resp.Body)
}

func (s *Sandbox) WriteFile(ctx context.Context, path string, data []byte) error {
	resp, err := s.raw(ctx, "POST", "/files/write?path="+url.QueryEscape(path), bytes.NewReader(data))
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

func (s *Sandbox) ListFiles(ctx context.Context, path string, recursive bool, maxDepth int) ([]FileInfo, bool, error) {
	q := url.Values{"path": {path}}
	if recursive {
		q.Set("recursive", "1")
		if maxDepth > 0 {
			q.Set("max_depth", fmt.Sprint(maxDepth))
		}
	}
	var out struct {
		Entries   []FileInfo `json:"entries"`
		Truncated bool       `json:"truncated"`
	}
	err := s.do(ctx, "GET", "/files/list?"+q.Encode(), nil, &out)
	return out.Entries, out.Truncated, err
}

func (s *Sandbox) Remove(ctx context.Context, path string, recursive bool) error {
	q := "path=" + url.QueryEscape(path)
	if recursive {
		q += "&recursive=1"
	}
	return s.do(ctx, "DELETE", "/files?"+q, nil, nil)
}

func (s *Sandbox) Mkdir(ctx context.Context, path string) error {
	return s.do(ctx, "POST", "/files/mkdir", map[string]string{"path": path}, nil)
}

func (s *Sandbox) Move(ctx context.Context, from, to string) error {
	return s.do(ctx, "POST", "/files/move", map[string]string{"from": from, "to": to}, nil)
}

// ---- processes ----

type Command struct {
	Cmd       string            `json:"cmd,omitempty"`
	Args      []string          `json:"args,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	TimeoutMS int               `json:"timeout_ms,omitempty"`
	Stdin     string            `json:"stdin,omitempty"`
	Name      string            `json:"name,omitempty"`
}

type RunResult struct {
	ExitCode   int    `json:"exit_code"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	DurationMS int64  `json:"duration_ms"`
	TimedOut   bool   `json:"timed_out"`
	Truncated  bool   `json:"truncated,omitempty"`
}

// Run runs a command to completion.
func (s *Sandbox) Run(ctx context.Context, cmd Command) (RunResult, error) {
	var out RunResult
	err := s.do(ctx, "POST", "/process/run", cmd, &out)
	return out, err
}

// RunStream runs a command and calls onOutput for each chunk as it arrives.
func (s *Sandbox) RunStream(ctx context.Context, cmd Command, onOutput func(stream, data string)) (RunResult, error) {
	body, _ := json.Marshal(cmd)
	resp, err := s.raw(ctx, "POST", "/process/run?stream=1", bytes.NewReader(body))
	if err != nil {
		return RunResult{}, err
	}
	defer resp.Body.Close()
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 64<<10), 16<<20)
	var res RunResult
	for sc.Scan() {
		var ev struct {
			Type  string `json:"type"`
			Data  string `json:"data"`
			Error string `json:"error"`
			RunResult
		}
		if json.Unmarshal(sc.Bytes(), &ev) != nil {
			continue
		}
		switch ev.Type {
		case "stdout", "stderr":
			res.Stdout, res.Stderr = appendStream(res, ev.Type, ev.Data)
			if onOutput != nil {
				onOutput(ev.Type, ev.Data)
			}
		case "exit":
			res.ExitCode, res.DurationMS, res.TimedOut = ev.ExitCode, ev.DurationMS, ev.TimedOut
			return res, nil
		case "error":
			return res, errors.New(ev.Error)
		}
	}
	if err := sc.Err(); err != nil {
		return res, err
	}
	return res, errors.New("sandbox: stream ended without exit")
}

func appendStream(r RunResult, stream, data string) (string, string) {
	if stream == "stdout" {
		return r.Stdout + data, r.Stderr
	}
	return r.Stdout, r.Stderr + data
}

type ProcessInfo struct {
	ID        string     `json:"id"`
	Name      string     `json:"name,omitempty"`
	PID       int        `json:"pid"`
	Spec      Command    `json:"spec"`
	Status    string     `json:"status"`
	ExitCode  *int       `json:"exit_code,omitempty"`
	StartedAt time.Time  `json:"started_at"`
	EndedAt   *time.Time `json:"ended_at,omitempty"`
}

type LogChunk struct {
	Stream string `json:"stream"`
	Data   string `json:"data"`
	Offset int64  `json:"offset"`
}

type Logs struct {
	Chunks     []LogChunk `json:"chunks"`
	NextOffset int64      `json:"next_offset"`
	Status     string     `json:"status"`
	ExitCode   *int       `json:"exit_code,omitempty"`
}

// Text joins the chunks.
func (l Logs) Text() string {
	var b strings.Builder
	for _, c := range l.Chunks {
		b.WriteString(c.Data)
	}
	return b.String()
}

// Start starts a background process (dev servers, watchers).
func (s *Sandbox) Start(ctx context.Context, cmd Command) (ProcessInfo, error) {
	var out ProcessInfo
	err := s.do(ctx, "POST", "/process/start", cmd, &out)
	return out, err
}

func (s *Sandbox) Processes(ctx context.Context) ([]ProcessInfo, error) {
	var out struct {
		Processes []ProcessInfo `json:"processes"`
	}
	err := s.do(ctx, "GET", "/process", nil, &out)
	return out.Processes, err
}

func (s *Sandbox) Process(ctx context.Context, idOrName string) (ProcessInfo, error) {
	var out ProcessInfo
	err := s.do(ctx, "GET", "/process/"+url.PathEscape(idOrName), nil, &out)
	return out, err
}

func (s *Sandbox) ProcessLogs(ctx context.Context, idOrName string, offset int64) (Logs, error) {
	var out Logs
	err := s.do(ctx, "GET", fmt.Sprintf("/process/%s/logs?offset=%d", url.PathEscape(idOrName), offset), nil, &out)
	return out, err
}

func (s *Sandbox) SendStdin(ctx context.Context, idOrName string, data []byte, closeStdin bool) error {
	p := "/process/" + url.PathEscape(idOrName) + "/stdin"
	if closeStdin {
		p += "?close=1"
	}
	resp, err := s.raw(ctx, "POST", p, bytes.NewReader(data))
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

func (s *Sandbox) KillProcess(ctx context.Context, idOrName, signal string) error {
	if signal == "" {
		signal = "TERM"
	}
	return s.do(ctx, "POST", "/process/"+url.PathEscape(idOrName)+"/kill?signal="+url.QueryEscape(signal), map[string]any{}, nil)
}

// ---- ports ----

type Port struct {
	Port     int    `json:"port"`
	Address  string `json:"address"`
	Internal bool   `json:"internal"`
}

func (s *Sandbox) Ports(ctx context.Context) ([]Port, error) {
	var out struct {
		Ports []Port `json:"ports"`
	}
	err := s.do(ctx, "GET", "/ports", nil, &out)
	return out.Ports, err
}

// ---- browser ----

// Target picks an element: a CSS selector, a snapshot ref ("e12") or a point.
type Target struct {
	Selector string   `json:"selector,omitempty"`
	Ref      string   `json:"ref,omitempty"`
	X        *float64 `json:"x,omitempty"`
	Y        *float64 `json:"y,omitempty"`
}

type PageInfo struct {
	URL    string `json:"url"`
	Title  string `json:"title"`
	Loaded bool   `json:"loaded,omitempty"`
}

func (s *Sandbox) Goto(ctx context.Context, u string) (PageInfo, error) {
	var out PageInfo
	err := s.do(ctx, "POST", "/browser/goto", map[string]any{"url": u}, &out)
	return out, err
}

// Snapshot returns the page's accessibility tree as text with [ref=eN] markers.
func (s *Sandbox) Snapshot(ctx context.Context) (string, error) {
	resp, err := s.raw(ctx, "GET", "/browser/snapshot?format=text", nil)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return string(b), err
}

func (s *Sandbox) Click(ctx context.Context, t Target) (PageInfo, error) {
	var out PageInfo
	err := s.do(ctx, "POST", "/browser/click", t, &out)
	return out, err
}

type TypeOptions struct {
	Target
	Text   string `json:"text"`
	Clear  bool   `json:"clear,omitempty"`
	Submit bool   `json:"submit,omitempty"`
}

func (s *Sandbox) Type(ctx context.Context, o TypeOptions) (PageInfo, error) {
	var out PageInfo
	err := s.do(ctx, "POST", "/browser/type", o, &out)
	return out, err
}

func (s *Sandbox) Press(ctx context.Context, keys ...string) (PageInfo, error) {
	var out PageInfo
	err := s.do(ctx, "POST", "/browser/press", map[string]any{"keys": keys}, &out)
	return out, err
}

func (s *Sandbox) Scroll(ctx context.Context, t Target, dx, dy float64) (PageInfo, error) {
	body := map[string]any{"dx": dx, "dy": dy}
	if t.Selector != "" {
		body["selector"] = t.Selector
	}
	if t.Ref != "" {
		body["ref"] = t.Ref
	}
	var out PageInfo
	err := s.do(ctx, "POST", "/browser/scroll", body, &out)
	return out, err
}

func (s *Sandbox) Eval(ctx context.Context, expression string) (json.RawMessage, error) {
	var out struct {
		Value json.RawMessage `json:"value"`
	}
	err := s.do(ctx, "POST", "/browser/eval", map[string]string{"expression": expression}, &out)
	return out.Value, err
}

// Screenshot returns PNG (or JPEG when quality > 0) bytes.
func (s *Sandbox) Screenshot(ctx context.Context, fullPage bool, jpegQuality int) ([]byte, string, error) {
	q := url.Values{}
	mime := "image/png"
	if fullPage {
		q.Set("full_page", "1")
	}
	if jpegQuality > 0 {
		q.Set("format", "jpeg")
		q.Set("quality", fmt.Sprint(jpegQuality))
		mime = "image/jpeg"
	}
	resp, err := s.raw(ctx, "GET", "/browser/screenshot?"+q.Encode(), nil)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return b, mime, err
}

// ---- http helpers ----

func doJSON(ctx context.Context, hc *http.Client, method, u, auth string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, body)
	if err != nil {
		return err
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", auth)
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return readAPIError(resp)
	}
	if out == nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func readAPIError(resp *http.Response) error {
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	var e struct {
		Error string `json:"error"`
	}
	msg := strings.TrimSpace(string(b))
	if json.Unmarshal(b, &e) == nil && e.Error != "" {
		msg = e.Error
	}
	return &APIError{Status: resp.StatusCode, Message: msg}
}
