// Command sandbox-mcp is an MCP server that gives an agent a sandbox:
// shell commands, files, background processes, a real browser and
// preview URLs.
//
// Platform mode (control plane):  SANDBOX_API_URL + SANDBOX_API_KEY
// Direct mode (one sandbox):      SANDBOX_URL + SANDBOX_TOKEN
//
// Transport: stdio by default, or streamable HTTP with --http :8090.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var version = "dev"

func main() {
	httpAddr := flag.String("http", os.Getenv("SANDBOX_MCP_HTTP"), "serve streamable HTTP on this address instead of stdio")
	flag.Parse()

	b, err := backendFromEnv()
	if err != nil {
		log.Fatal(err)
	}
	newServer := func() *mcp.Server { return NewServer(b) }

	if *httpAddr != "" {
		bearer := os.Getenv("SANDBOX_MCP_HTTP_TOKEN")
		h := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return newServer() }, nil)
		var handler http.Handler = h
		if bearer != "" {
			handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer "+bearer {
					http.Error(w, "unauthorized", http.StatusUnauthorized)
					return
				}
				h.ServeHTTP(w, r)
			})
		}
		log.Printf("sandbox-mcp %s: streamable HTTP on %s (%s mode)", version, *httpAddr, b.mode())
		srv := &http.Server{Addr: *httpAddr, Handler: handler, ReadHeaderTimeout: 10 * time.Second}
		log.Fatal(srv.ListenAndServe())
	}
	if err := newServer().Run(context.Background(), &mcp.StdioTransport{}); err != nil {
		fmt.Fprintln(os.Stderr, "sandbox-mcp:", err)
		os.Exit(1)
	}
}
