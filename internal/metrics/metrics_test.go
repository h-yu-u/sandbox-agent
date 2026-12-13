package metrics

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestInstrumentKeepsHijackAndCountsCodes(t *testing.T) {
	up := websocket.Upgrader{}
	h := Instrument("test", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ws" {
			c, err := up.Upgrade(w, r, nil)
			if err != nil {
				t.Error(err)
				return
			}
			_ = c.WriteMessage(websocket.TextMessage, []byte("hi"))
			c.Close()
			return
		}
		http.Error(w, "nope", http.StatusTeapot)
	}))
	ts := httptest.NewServer(h)
	defer ts.Close()
	resp, err := http.Get(ts.URL + "/x")
	if err != nil || resp.StatusCode != http.StatusTeapot {
		t.Fatal(err, resp)
	}
	resp.Body.Close()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(ts.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatalf("websocket through Instrument: %v", err)
	}
	if _, msg, err := c.ReadMessage(); err != nil || string(msg) != "hi" {
		t.Fatal(err, msg)
	}
	c.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	Serve(ctx, "127.0.0.1:19390", slogDiscard())
	var body string
	for range 50 {
		if r, err := http.Get("http://127.0.0.1:19390/metrics"); err == nil {
			b, _ := io.ReadAll(r.Body)
			r.Body.Close()
			body = string(b)
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !strings.Contains(body, `sandbox_http_request_duration_seconds_count{code="4xx",service="test"} 1`) {
		t.Fatalf("metric missing:\n%s", body)
	}
}

func slogDiscard() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }
