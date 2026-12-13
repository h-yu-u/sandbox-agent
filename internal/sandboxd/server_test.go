package sandboxd

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const testToken = "secret-token"

func newTestServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	ws := t.TempDir()
	if real, err := filepath.EvalSymlinks(ws); err == nil {
		ws = real
	}
	srv := New(Config{Token: testToken, Workspace: ws, CDPAddr: "127.0.0.1:1", VNCAddr: "127.0.0.1:1"}, nil)
	ts := httptest.NewServer(srv)
	t.Cleanup(func() { ts.Close(); srv.Close() })
	return ts, ws
}

func do(t *testing.T, ts *httptest.Server, method, path string, body io.Reader) *http.Response {
	t.Helper()
	req, err := http.NewRequest(method, ts.URL+path, body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func decode[T any](t *testing.T, resp *http.Response) T {
	t.Helper()
	var v T
	if err := json.NewDecoder(resp.Body).Decode(&v); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return v
}

func TestAuth(t *testing.T) {
	ts, _ := newTestServer(t)
	resp, _ := http.Get(ts.URL + "/files/list")
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no token: got %d", resp.StatusCode)
	}
	resp, _ = http.Get(ts.URL + "/health")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("health should be open: got %d", resp.StatusCode)
	}
	resp, _ = http.Get(ts.URL + "/files/list?token=" + testToken)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("query token: got %d", resp.StatusCode)
	}
	if len(resp.Cookies()) == 0 || resp.Cookies()[0].Name != "sandbox_token" {
		t.Fatalf("query token should set cookie")
	}
}

func TestFiles(t *testing.T) {
	ts, ws := newTestServer(t)

	resp := do(t, ts, "POST", "/files/write?path=src/app.js", strings.NewReader("console.log(1)\n"))
	if resp.StatusCode != 200 {
		t.Fatalf("write: %d", resp.StatusCode)
	}
	if b, _ := os.ReadFile(filepath.Join(ws, "src/app.js")); string(b) != "console.log(1)\n" {
		t.Fatalf("file content %q", b)
	}
	do(t, ts, "POST", "/files/write?path=src/app.js&append=1", strings.NewReader("x"))

	resp = do(t, ts, "GET", "/files/read?path=src/app.js", nil)
	b, _ := io.ReadAll(resp.Body)
	if string(b) != "console.log(1)\nx" {
		t.Fatalf("read %q", b)
	}

	resp = do(t, ts, "GET", "/files/list?recursive=1", nil)
	list := decode[struct {
		Entries []FileInfo `json:"entries"`
	}](t, resp)
	if len(list.Entries) != 2 || list.Entries[0].Type != "dir" || list.Entries[1].Name != "app.js" {
		t.Fatalf("list: %+v", list.Entries)
	}

	resp = do(t, ts, "POST", "/files/move", strings.NewReader(`{"from":"src/app.js","to":"lib/main.js"}`))
	if resp.StatusCode != 200 {
		t.Fatalf("move: %d", resp.StatusCode)
	}
	resp = do(t, ts, "GET", "/files/stat?path=lib/main.js", nil)
	if fi := decode[FileInfo](t, resp); fi.Size != 16 {
		t.Fatalf("stat: %+v", fi)
	}
	resp = do(t, ts, "DELETE", "/files?path=lib&recursive=1", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("delete: %d", resp.StatusCode)
	}
	resp = do(t, ts, "GET", "/files/read?path=lib/main.js", nil)
	if resp.StatusCode != 404 {
		t.Fatalf("read deleted: %d", resp.StatusCode)
	}
	resp = do(t, ts, "DELETE", "/files?path="+ws, nil)
	if resp.StatusCode != 400 {
		t.Fatalf("deleting workspace must be refused: %d", resp.StatusCode)
	}
}

func TestFileWatch(t *testing.T) {
	ts, ws := newTestServer(t)
	u := "ws" + strings.TrimPrefix(ts.URL, "http") + "/files/watch?recursive=1&token=" + testToken
	conn, _, err := websocket.DefaultDialer.Dial(u, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	time.Sleep(100 * time.Millisecond)
	os.WriteFile(filepath.Join(ws, "a.txt"), []byte("hi"), 0o644)
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var ev FileEvent
	if err := conn.ReadJSON(&ev); err != nil {
		t.Fatal(err)
	}
	if ev.Path != filepath.Join(ws, "a.txt") || ev.Op != "create" {
		t.Fatalf("event %+v", ev)
	}
}

func TestProcessRun(t *testing.T) {
	ts, ws := newTestServer(t)
	resp := do(t, ts, "POST", "/process/run", strings.NewReader(`{"cmd":"echo out; echo err >&2; pwd; exit 3"}`))
	res := decode[RunResult](t, resp)
	if res.ExitCode != 3 || res.Stdout != "out\n"+ws+"\n" || res.Stderr != "err\n" {
		t.Fatalf("run: %+v", res)
	}

	resp = do(t, ts, "POST", "/process/run", strings.NewReader(`{"cmd":"sleep 5","timeout_ms":200}`))
	res = decode[RunResult](t, resp)
	if !res.TimedOut || res.DurationMS > 3000 {
		t.Fatalf("timeout: %+v", res)
	}

	resp = do(t, ts, "POST", "/process/run", strings.NewReader(`{"args":["cat"],"stdin":"piped"}`))
	if res = decode[RunResult](t, resp); res.Stdout != "piped" {
		t.Fatalf("stdin: %+v", res)
	}
}

func TestProcessRunStream(t *testing.T) {
	ts, _ := newTestServer(t)
	resp := do(t, ts, "POST", "/process/run?stream=1", strings.NewReader(`{"cmd":"echo a; sleep 0.1; echo b"}`))
	sc := bufio.NewScanner(resp.Body)
	var types, data []string
	for sc.Scan() {
		var m map[string]any
		json.Unmarshal(sc.Bytes(), &m)
		types = append(types, m["type"].(string))
		if d, ok := m["data"].(string); ok {
			data = append(data, d)
		}
	}
	if strings.Join(data, "") != "a\nb\n" || types[len(types)-1] != "exit" {
		t.Fatalf("stream types=%v data=%q", types, data)
	}
}

func TestBackgroundProcess(t *testing.T) {
	ts, _ := newTestServer(t)
	resp := do(t, ts, "POST", "/process/start", strings.NewReader(`{"cmd":"echo started; read line; echo got:$line; sleep 30","name":"dev"}`))
	if resp.StatusCode != 201 {
		t.Fatalf("start: %d", resp.StatusCode)
	}
	p := decode[ProcessInfo](t, resp)
	if p.Status != "running" || p.PID == 0 {
		t.Fatalf("proc %+v", p)
	}
	do(t, ts, "POST", "/process/dev/stdin", strings.NewReader("hello\n"))

	// Follow logs until "got:hello" shows up.
	deadline := time.Now().Add(5 * time.Second)
	var all string
	for time.Now().Before(deadline) && !strings.Contains(all, "got:hello") {
		resp = do(t, ts, "GET", "/process/"+p.ID+"/logs", nil)
		logs := decode[struct {
			Chunks []Chunk `json:"chunks"`
		}](t, resp)
		all = ""
		for _, c := range logs.Chunks {
			all += c.Data
		}
		time.Sleep(50 * time.Millisecond)
	}
	if all != "started\ngot:hello\n" {
		t.Fatalf("logs %q", all)
	}

	resp = do(t, ts, "POST", "/process/dev/kill", nil)
	p = decode[ProcessInfo](t, resp)
	if p.Status != "exited" || p.ExitCode == nil || *p.ExitCode != 128+15 {
		t.Fatalf("after kill: %+v", p)
	}

	// follow=1 on an exited process returns everything and an exit line.
	resp = do(t, ts, "GET", "/process/"+p.ID+"/logs?follow=1", nil)
	b, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(b), `"type":"exit"`) {
		t.Fatalf("follow: %s", b)
	}
}

func TestPTY(t *testing.T) {
	ts, _ := newTestServer(t)
	u := "ws" + strings.TrimPrefix(ts.URL, "http") + "/pty?cols=80&rows=24&token=" + testToken
	conn, _, err := websocket.DefaultDialer.Dial(u, nil)
	if err != nil {
		t.Fatal(err)
	}
	var hello struct{ Type, ID string }
	if err := conn.ReadJSON(&hello); err != nil || hello.Type != "session" {
		t.Fatalf("hello %+v %v", hello, err)
	}
	conn.WriteMessage(websocket.TextMessage, []byte(`{"type":"resize","cols":100,"rows":30}`))
	conn.WriteMessage(websocket.BinaryMessage, []byte("stty size; echo MARK$((40+2))\n"))
	readUntil := func(c *websocket.Conn, want string) string {
		var out string
		c.SetReadDeadline(time.Now().Add(5 * time.Second))
		for !strings.Contains(out, want) {
			_, b, err := c.ReadMessage()
			if err != nil {
				t.Fatalf("read: %v (have %q)", err, out)
			}
			out += string(b)
		}
		return out
	}
	out := readUntil(conn, "MARK42")
	if !strings.Contains(out, "30 100") {
		t.Fatalf("resize not applied: %q", out)
	}
	conn.Close()

	// Reattach: scrollback is replayed.
	conn2, _, err := websocket.DefaultDialer.Dial(strings.Replace(u, "/pty?", "/pty?session="+hello.ID+"&", 1), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn2.Close()
	readUntil(conn2, "MARK42")

	resp := do(t, ts, "GET", "/pty/sessions", nil)
	list := decode[struct {
		Sessions []map[string]any `json:"sessions"`
	}](t, resp)
	if len(list.Sessions) != 1 {
		t.Fatalf("sessions %+v", list)
	}
}

func TestParseProcNetTCP(t *testing.T) {
	v4 := `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0000000000000000 100 0 0 10 0
   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2 1 0000000000000000 100 0 0 10 0
   2: 0100007F:0BB8 0100007F:D2F0 01 00000000:00000000 00:00000000 00000000  1000        0 3 1 0000000000000000 100 0 0 10 0
`
	ports, err := parseProcNetTCP(strings.NewReader(v4), false)
	if err != nil || len(ports) != 2 {
		t.Fatalf("%v %+v", err, ports)
	}
	if ports[0].Port != 3000 || ports[0].Address != "127.0.0.1" || ports[1].Port != 8080 || ports[1].Address != "0.0.0.0" {
		t.Fatalf("%+v", ports)
	}
	v6 := `  sl  local_address                         remote_address                        st
   0: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A 0
   1: 00000000000000000000000001000000:1436 00000000000000000000000000000000:0000 0A 0
`
	ports, err = parseProcNetTCP(strings.NewReader(v6), true)
	if err != nil || len(ports) != 2 || ports[0].Port != 5173 || ports[0].Address != "::" || ports[1].Address != "::1" {
		t.Fatalf("%v %+v", err, ports)
	}
}

func TestPortsAndProxy(t *testing.T) {
	ts, _ := newTestServer(t)
	// A "dev server" inside the sandbox.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var gotAuth, gotCookie, gotQuery string
	app := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth, gotCookie, gotQuery = r.Header.Get("Authorization"), r.Header.Get("Cookie"), r.URL.RawQuery
		fmt.Fprintf(w, "path=%s host=%s", r.URL.Path, r.Host)
	})}
	go app.Serve(ln)
	defer app.Close()
	port := ln.Addr().(*net.TCPAddr).Port

	if _, err := os.Stat("/proc/net/tcp"); err == nil {
		resp := do(t, ts, "GET", "/ports", nil)
		ports := decode[struct {
			Ports []ListeningPort `json:"ports"`
		}](t, resp)
		found := false
		for _, p := range ports.Ports {
			found = found || p.Port == port
		}
		if !found {
			t.Fatalf("port %d not listed: %+v", port, ports)
		}
	}

	resp := do(t, ts, "GET", fmt.Sprintf("/proxy/%d/assets/app.js?v=1&token=%s", port, testToken), nil)
	b, _ := io.ReadAll(resp.Body)
	if !strings.HasPrefix(string(b), "path=/assets/app.js") {
		t.Fatalf("path proxy: %s", b)
	}
	if gotAuth != "" || gotQuery != "v=1" {
		t.Fatalf("credentials leaked to app: auth=%q query=%q", gotAuth, gotQuery)
	}

	req, _ := http.NewRequest("GET", ts.URL+"/some/page", nil)
	req.Host = "3000-abc.sandbox.example.com"
	req.Header.Set("X-Sandbox-Port", fmt.Sprint(port))
	req.AddCookie(&http.Cookie{Name: "sandbox_token", Value: testToken})
	req.AddCookie(&http.Cookie{Name: "app_session", Value: "keep"})
	resp2, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp2.Body.Close()
	b, _ = io.ReadAll(resp2.Body)
	if string(b) != "path=/some/page host=3000-abc.sandbox.example.com" {
		t.Fatalf("header proxy: %s", b)
	}
	if gotCookie != "app_session=keep" {
		t.Fatalf("cookie filtering: %q", gotCookie)
	}

	resp = do(t, ts, "GET", "/proxy/1/", nil)
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("closed port: %d", resp.StatusCode)
	}
}

func TestRenderAXTree(t *testing.T) {
	raw := `[
	 {"nodeId":"1","role":{"value":"RootWebArea"},"name":{"value":"Demo"},"childIds":["2"],"backendDOMNodeId":1},
	 {"nodeId":"2","parentId":"1","role":{"value":"generic"},"name":{"value":""},"childIds":["3","4","6"],"backendDOMNodeId":2},
	 {"nodeId":"3","parentId":"2","role":{"value":"heading"},"name":{"value":"Hello"},"properties":[{"name":"level","value":{"value":1}}],"childIds":["5"],"backendDOMNodeId":3},
	 {"nodeId":"5","parentId":"3","role":{"value":"StaticText"},"name":{"value":"Hello"},"backendDOMNodeId":30},
	 {"nodeId":"4","parentId":"2","role":{"value":"textbox"},"name":{"value":"Email"},"value":{"value":"a@b.c"},"properties":[{"name":"focused","value":{"value":true}}],"backendDOMNodeId":4},
	 {"nodeId":"6","parentId":"2","ignored":true,"role":{"value":"none"},"childIds":["7"]},
	 {"nodeId":"7","parentId":"6","role":{"value":"button"},"name":{"value":"Go"},"properties":[{"name":"disabled","value":{"value":false}}],"backendDOMNodeId":7}
	]`
	var nodes []axNode
	if err := json.Unmarshal([]byte(raw), &nodes); err != nil {
		t.Fatal(err)
	}
	var sb strings.Builder
	renderAXTree(&sb, nodes, 100)
	want := `- heading "Hello" [level=1] [ref=e3]
- textbox "Email" value="a@b.c" [focused] [ref=e4]
- button "Go" [ref=e7]
`
	if sb.String() != want {
		t.Fatalf("got:\n%s\nwant:\n%s", sb.String(), want)
	}
}
