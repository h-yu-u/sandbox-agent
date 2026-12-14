package sandboxd

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Network recording and mocking for replayable tests.
//
// The browser's XHR/fetch traffic is intercepted with the CDP Fetch domain,
// so mocks need no change to the app and see HTTPS in clear text (the
// egress proxy cannot: it does not terminate TLS). Responses are kept as
// fixtures in a directory: index.json plus one body file per response.

// NetworkConfig selects what happens to the page's XHR/fetch requests.
type NetworkConfig struct {
	// Mode is live (default: untouched), record (pass through and save),
	// replay (answer from fixtures; a request with no fixture fails and is
	// reported as a miss) or replay-fallthrough (answer from fixtures, pass
	// misses through and record them).
	Mode string `json:"mode,omitempty"`
	// Dir holds the fixtures; relative paths are under the workspace.
	Dir string `json:"dir,omitempty"`
	// Ignore lists query and JSON body fields left out of matching
	// (timestamps, nonces, signatures). Defaults to defaultIgnore.
	Ignore []string `json:"ignore,omitempty"`
	// URLFilter, when set, limits recording/mocking to URLs containing it,
	// e.g. "/api/".
	URLFilter string `json:"url_filter,omitempty"`
}

var defaultIgnore = []string{"_", "_t", "t", "ts", "timestamp", "nonce", "sign", "signature", "traceId", "requestId"}

const (
	netLive        = "live"
	netRecord      = "record"
	netReplay      = "replay"
	netFallthrough = "replay-fallthrough"
)

func (n *NetworkConfig) validate() error {
	switch n.Mode {
	case "", netLive:
	case netRecord, netReplay, netFallthrough:
		if n.Dir == "" {
			return fmt.Errorf("network.dir is required for mode %s", n.Mode)
		}
	default:
		return fmt.Errorf("network.mode must be live, record, replay or replay-fallthrough, not %q", n.Mode)
	}
	return nil
}

func (n NetworkConfig) ignore() []string {
	if len(n.Ignore) > 0 {
		return n.Ignore
	}
	return defaultIgnore
}

// Fixture is one recorded response.
type Fixture struct {
	Key       string            `json:"key"`
	Seq       int               `json:"seq"` // 0 = first time this key was seen
	Method    string            `json:"method"`
	URL       string            `json:"url"`
	Operation string            `json:"operation,omitempty"` // GraphQL operationName
	Status    int               `json:"status"`
	Headers   map[string]string `json:"headers,omitempty"`
	BodyFile  string            `json:"body_file,omitempty"`
}

type fixtureIndex struct {
	Version  int       `json:"version"`
	Fixtures []Fixture `json:"fixtures"`
}

// NetworkMiss is a request that replay had no fixture for.
type NetworkMiss struct {
	Method string    `json:"method"`
	URL    string    `json:"url"`
	Key    string    `json:"key"`
	At     time.Time `json:"at"`
}

type fixtureStore struct {
	dir      string
	fixtures []Fixture
	seen     map[string]int // key -> requests seen so far (sequence position)
}

// netState is touched from CDP event callbacks, so it has its own lock.
type netState struct {
	mu       sync.Mutex
	reqs     map[string]reqInfo
	cfg      NetworkConfig
	dialogs  string
	store    *fixtureStore
	misses   []NetworkMiss
	recorded int
	served   int
	errs     []string
}

type reqInfo struct {
	start time.Time
	typ   string
}

func newNetState() *netState { return &netState{reqs: map[string]reqInfo{}} }

func (n *netState) reset() {
	n.mu.Lock()
	n.reqs = map[string]reqInfo{}
	n.mu.Unlock()
}

func (n *netState) setPolicy(dialogs string, cfg NetworkConfig) {
	n.mu.Lock()
	n.dialogs, n.cfg = dialogs, cfg
	n.mu.Unlock()
}

func (n *netState) dialogPolicy() string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.dialogs
}

func (n *netState) onEvent(method string, params json.RawMessage) {
	var p struct {
		RequestID string `json:"requestId"`
		Type      string `json:"type"`
	}
	_ = json.Unmarshal(params, &p)
	n.mu.Lock()
	defer n.mu.Unlock()
	switch method {
	case "Network.requestWillBeSent":
		if p.Type == "EventSource" || p.Type == "WebSocket" {
			return
		}
		if _, ok := n.reqs[p.RequestID]; !ok { // redirects reuse the id
			n.reqs[p.RequestID] = reqInfo{start: time.Now(), typ: p.Type}
		}
	case "Network.loadingFinished", "Network.loadingFailed":
		delete(n.reqs, p.RequestID)
	}
}

// longPoll requests are not counted as "in flight" for idleness.
const longPoll = 15 * time.Second

func (n *netState) inflight() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	k := 0
	for _, r := range n.reqs {
		if time.Since(r.start) < longPoll {
			k++
		}
	}
	return k
}

// missCount is used to tell which misses happened during one step.
func (n *netState) missCount() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return len(n.misses)
}

func (n *netState) missesSince(i int) []NetworkMiss {
	n.mu.Lock()
	defer n.mu.Unlock()
	if i >= len(n.misses) {
		return nil
	}
	return append([]NetworkMiss(nil), n.misses[i:]...)
}

// NetworkStatus is what GET /browser/network reports.
type NetworkStatus struct {
	Config   NetworkConfig `json:"config"`
	Inflight int           `json:"inflight"`
	Fixtures []Fixture     `json:"fixtures,omitempty"`
	Recorded int           `json:"recorded"`
	Served   int           `json:"served"`
	Misses   []NetworkMiss `json:"misses,omitempty"`
	Errors   []string      `json:"errors,omitempty"`
}

func (b *Browser) NetworkStatus() NetworkStatus {
	n := b.net
	st := NetworkStatus{Inflight: n.inflight()}
	n.mu.Lock()
	defer n.mu.Unlock()
	st.Config, st.Recorded, st.Served = n.cfg, n.recorded, n.served
	st.Misses = append(st.Misses, n.misses...)
	st.Errors = append(st.Errors, n.errs...)
	if n.store != nil {
		st.Fixtures = append(st.Fixtures, n.store.fixtures...)
	}
	return st
}

func (b *Browser) fixtureDir(dir string) string {
	if dir == "" || filepath.IsAbs(dir) || b.workspace == "" {
		return dir
	}
	return filepath.Join(b.workspace, dir)
}

// loadFixtures prepares the store for cfg: record starts empty, the replay
// modes read index.json. Counters and misses start over.
func (b *Browser) loadFixtures(cfg NetworkConfig) error {
	var st *fixtureStore
	switch cfg.Mode {
	case netRecord:
		dir := b.fixtureDir(cfg.Dir)
		if err := os.MkdirAll(filepath.Join(dir, "bodies"), 0o755); err != nil {
			return err
		}
		st = &fixtureStore{dir: dir, seen: map[string]int{}}
		if err := st.save(); err != nil {
			return err
		}
	case netReplay, netFallthrough:
		dir := b.fixtureDir(cfg.Dir)
		st = &fixtureStore{dir: dir, seen: map[string]int{}}
		raw, err := os.ReadFile(filepath.Join(dir, "index.json"))
		switch {
		case err == nil:
			var idx fixtureIndex
			if err := json.Unmarshal(raw, &idx); err != nil {
				return fmt.Errorf("%s/index.json: %w", cfg.Dir, err)
			}
			st.fixtures = idx.Fixtures
		case errors.Is(err, os.ErrNotExist) && cfg.Mode == netFallthrough:
			if err := os.MkdirAll(filepath.Join(dir, "bodies"), 0o755); err != nil {
				return err
			}
		default:
			return fmt.Errorf("no fixtures to replay: %w", err)
		}
	}
	n := b.net
	n.mu.Lock()
	n.store, n.misses, n.errs, n.recorded, n.served = st, nil, nil, 0, 0
	n.mu.Unlock()
	return nil
}

func (s *fixtureStore) save() error {
	b, err := json.MarshalIndent(fixtureIndex{Version: 1, Fixtures: s.fixtures}, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(s.dir, "index.json.tmp")
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(s.dir, "index.json"))
}

// lookup returns the fixture for the next occurrence of key: the one with
// the matching sequence number, or the last one recorded for the key.
func (s *fixtureStore) lookup(key string) (*Fixture, bool) {
	seq := s.seen[key]
	s.seen[key] = seq + 1
	var last *Fixture
	for i := range s.fixtures {
		f := &s.fixtures[i]
		if f.Key != key {
			continue
		}
		if f.Seq == seq {
			return f, true
		}
		if last == nil || f.Seq > last.Seq {
			last = f
		}
	}
	return last, last != nil
}

func (b *Browser) applyNetwork(ctx context.Context, c *cdpConn) error {
	cfg := b.env.Network
	types := []string{"XHR", "Fetch"}
	var patterns []map[string]any
	switch cfg.Mode {
	case netRecord:
		for _, t := range types {
			patterns = append(patterns, map[string]any{"urlPattern": "*", "resourceType": t, "requestStage": "Response"})
		}
	case netReplay, netFallthrough:
		for _, t := range types {
			patterns = append(patterns, map[string]any{"urlPattern": "*", "resourceType": t, "requestStage": "Request"})
		}
	default:
		return c.Call(ctx, "Fetch.disable", nil, nil)
	}
	return c.Call(ctx, "Fetch.enable", map[string]any{"patterns": patterns}, nil)
}

type pausedRequest struct {
	RequestID string `json:"requestId"`
	NetworkID string `json:"networkId"`
	Request   struct {
		URL         string `json:"url"`
		Method      string `json:"method"`
		PostData    string `json:"postData"`
		HasPostData bool   `json:"hasPostData"`
	} `json:"request"`
	ResponseStatusCode int `json:"responseStatusCode"`
	ResponseHeaders    []struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	} `json:"responseHeaders"`
}

func (b *Browser) onRequestPaused(c *cdpConn, params json.RawMessage) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var p pausedRequest
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	n := b.net
	n.mu.Lock()
	cfg := n.cfg
	n.mu.Unlock()
	cont := func(extra map[string]any) {
		args := map[string]any{"requestId": p.RequestID}
		for k, v := range extra {
			args[k] = v
		}
		if err := c.Call(ctx, "Fetch.continueRequest", args, nil); err != nil {
			n.noteErr(err)
		}
	}
	if cfg.URLFilter != "" && !strings.Contains(p.Request.URL, cfg.URLFilter) {
		cont(nil)
		return
	}
	body := p.Request.PostData
	if body == "" && p.Request.HasPostData && p.NetworkID != "" {
		var pd struct {
			PostData string `json:"postData"`
		}
		if c.Call(ctx, "Network.getRequestPostData", map[string]any{"requestId": p.NetworkID}, &pd) == nil {
			body = pd.PostData
		}
	}
	key, op := matchKey(p.Request.Method, p.Request.URL, []byte(body), cfg.ignore())

	if p.ResponseStatusCode != 0 { // response stage: record
		b.recordResponse(ctx, c, p, key, op)
		cont(nil)
		return
	}
	n.mu.Lock()
	var f *Fixture
	var hit bool
	var dir string
	if n.store != nil {
		f, hit = n.store.lookup(key)
		dir = n.store.dir
	}
	if !hit && cfg.Mode == netReplay {
		n.misses = append(n.misses, NetworkMiss{Method: p.Request.Method, URL: p.Request.URL, Key: key, At: time.Now()})
	}
	n.mu.Unlock()
	if !hit {
		if cfg.Mode == netFallthrough {
			cont(map[string]any{"interceptResponse": true})
			return
		}
		if err := c.Call(ctx, "Fetch.failRequest", map[string]any{"requestId": p.RequestID, "errorReason": "Failed"}, nil); err != nil {
			n.noteErr(err)
		}
		return
	}
	var data []byte
	if f.BodyFile != "" {
		var err error
		if data, err = os.ReadFile(filepath.Join(dir, f.BodyFile)); err != nil {
			n.noteErr(err)
		}
	}
	headers := []map[string]string{}
	for k, v := range f.Headers {
		headers = append(headers, map[string]string{"name": k, "value": v})
	}
	sort.Slice(headers, func(i, j int) bool { return headers[i]["name"] < headers[j]["name"] })
	status := f.Status
	if status == 0 {
		status = 200
	}
	if err := c.Call(ctx, "Fetch.fulfillRequest", map[string]any{
		"requestId": p.RequestID, "responseCode": status, "responseHeaders": headers,
		"body": base64.StdEncoding.EncodeToString(data)}, nil); err != nil {
		n.noteErr(err)
		return
	}
	n.mu.Lock()
	n.served++
	n.mu.Unlock()
}

// Response headers that are not replayed: the body is stored decoded, and
// cookies are credentials.
var droppedHeaders = map[string]bool{"content-length": true, "content-encoding": true,
	"transfer-encoding": true, "set-cookie": true, "connection": true, "date": true}

func (b *Browser) recordResponse(ctx context.Context, c *cdpConn, p pausedRequest, key, op string) {
	n := b.net
	var res struct {
		Body          string `json:"body"`
		Base64Encoded bool   `json:"base64Encoded"`
	}
	var data []byte
	if p.ResponseStatusCode < 300 || p.ResponseStatusCode >= 400 { // redirects have no body
		if err := c.Call(ctx, "Fetch.getResponseBody", map[string]any{"requestId": p.RequestID}, &res); err != nil {
			n.noteErr(fmt.Errorf("%s: %w", p.Request.URL, err))
		} else if res.Base64Encoded {
			data, _ = base64.StdEncoding.DecodeString(res.Body)
		} else {
			data = []byte(res.Body)
		}
	}
	headers := map[string]string{}
	for _, h := range p.ResponseHeaders {
		if !droppedHeaders[strings.ToLower(h.Name)] {
			headers[strings.ToLower(h.Name)] = h.Value
		}
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	st := n.store
	if st == nil {
		return
	}
	seq := st.seen[key]
	st.seen[key] = seq + 1
	f := Fixture{Key: key, Seq: seq, Method: p.Request.Method, URL: p.Request.URL, Operation: op,
		Status: p.ResponseStatusCode, Headers: headers}
	if len(data) > 0 {
		f.BodyFile = fmt.Sprintf("bodies/%03d%s", len(st.fixtures)+1, bodyExt(headers["content-type"]))
		if err := os.WriteFile(filepath.Join(st.dir, f.BodyFile), data, 0o644); err != nil {
			n.errs = append(n.errs, err.Error())
			return
		}
	}
	st.fixtures = append(st.fixtures, f)
	n.recorded++
	if err := st.save(); err != nil {
		n.errs = append(n.errs, err.Error())
	}
}

func (n *netState) noteErr(err error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if len(n.errs) < 50 {
		n.errs = append(n.errs, err.Error())
	}
}

func bodyExt(ct string) string {
	switch {
	case strings.Contains(ct, "json"):
		return ".json"
	case strings.Contains(ct, "html"):
		return ".html"
	case strings.HasPrefix(ct, "text/"):
		return ".txt"
	}
	return ".bin"
}

// matchKey identifies a request independent of host, query order and
// volatile fields: "METHOD /path?sorted&query [body-hash]". GraphQL
// requests (a JSON body with operationName) are keyed by operation name and
// a hash of their variables, since they all POST to the same URL.
func matchKey(method, rawURL string, body []byte, ignore []string) (key, op string) {
	skip := map[string]bool{}
	for _, k := range ignore {
		skip[k] = true
	}
	path, query := rawURL, ""
	if u, err := url.Parse(rawURL); err == nil {
		path = u.EscapedPath()
		if path == "" {
			path = "/"
		}
		q := u.Query()
		for k := range q {
			if skip[k] {
				delete(q, k)
			}
		}
		query = q.Encode() // sorted by key
	}
	key = strings.ToUpper(method) + " " + path
	if query != "" {
		key += "?" + query
	}
	if len(body) == 0 {
		return key, ""
	}
	var v any
	if json.Unmarshal(body, &v) == nil {
		if m, ok := v.(map[string]any); ok {
			if name, ok := m["operationName"].(string); ok && name != "" {
				vars, _ := json.Marshal(stripFields(m["variables"], skip))
				return key + " gql:" + name + ":" + shortHash(vars), name
			}
		}
		canon, _ := json.Marshal(stripFields(v, skip))
		return key + " " + shortHash(canon), ""
	}
	if form, err := url.ParseQuery(string(body)); err == nil && strings.Contains(string(body), "=") {
		for k := range form {
			if skip[k] {
				delete(form, k)
			}
		}
		return key + " " + shortHash([]byte(form.Encode())), ""
	}
	return key + " " + shortHash(body), ""
}

func stripFields(v any, skip map[string]bool) any {
	switch t := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, x := range t {
			if !skip[k] {
				out[k] = stripFields(x, skip)
			}
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, x := range t {
			out[i] = stripFields(x, skip)
		}
		return out
	}
	return v
}

func shortHash(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:6])
}
