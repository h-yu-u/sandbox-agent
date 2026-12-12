package main

import (
	"context"
	"errors"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/h-yu-u/sandbox-agent/pkg/sandbox"
)

// backend resolves sandbox handles for tool calls.
type backend struct {
	client *sandbox.Client  // platform mode
	direct *sandbox.Sandbox // direct mode
	create sandbox.CreateOptions

	mu      sync.Mutex
	handles map[string]*sandbox.Sandbox
	current string // default sandbox for calls without sandbox_id
}

func backendFromEnv() (*backend, error) {
	b := &backend{handles: map[string]*sandbox.Sandbox{}}
	switch {
	case os.Getenv("SANDBOX_URL") != "":
		b.direct = sandbox.Connect(os.Getenv("SANDBOX_URL"), os.Getenv("SANDBOX_TOKEN"))
	case os.Getenv("SANDBOX_API_URL") != "" && os.Getenv("SANDBOX_API_KEY") != "":
		b.client = sandbox.NewClient(os.Getenv("SANDBOX_API_URL"), os.Getenv("SANDBOX_API_KEY"))
		b.current = os.Getenv("SANDBOX_ID")
		b.create.Template = os.Getenv("SANDBOX_TEMPLATE")
		if v, err := strconv.Atoi(os.Getenv("SANDBOX_IDLE_TIMEOUT")); err == nil {
			b.create.IdleTimeout = v
		}
	default:
		return nil, errors.New("set SANDBOX_API_URL and SANDBOX_API_KEY (platform), or SANDBOX_URL and SANDBOX_TOKEN (one sandbox)")
	}
	return b, nil
}

func (b *backend) mode() string {
	if b.direct != nil {
		return "direct"
	}
	return "platform"
}

var errNoSandbox = errors.New("no sandbox yet: call create_sandbox first, or pass sandbox_id")

// get returns the sandbox for a call. In platform mode with no sandbox yet,
// one is created on first use so agents can start working right away.
func (b *backend) get(ctx context.Context, id string) (*sandbox.Sandbox, error) {
	if b.direct != nil {
		return b.direct, nil
	}
	b.mu.Lock()
	if id == "" {
		id = b.current
	}
	sb := b.handles[id]
	b.mu.Unlock()
	if sb != nil {
		return sb, nil
	}
	if id == "" {
		info, _, err := b.createSandbox(ctx, b.create)
		if err != nil {
			return nil, err
		}
		return b.get(ctx, info.ID)
	}
	sb, err := b.client.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	b.mu.Lock()
	b.handles[id] = sb
	b.current = id
	b.mu.Unlock()
	return sb, nil
}

func (b *backend) createSandbox(ctx context.Context, opts sandbox.CreateOptions) (sandbox.Info, sandbox.URLs, error) {
	if b.client == nil {
		return sandbox.Info{}, sandbox.URLs{}, errors.New("create_sandbox needs platform mode (SANDBOX_API_URL + SANDBOX_API_KEY)")
	}
	if opts.Template == "" {
		opts.Template = b.create.Template
	}
	if opts.IdleTimeout == 0 {
		opts.IdleTimeout = b.create.IdleTimeout
	}
	cctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	sb, err := b.client.Create(cctx, opts)
	if err != nil {
		return sandbox.Info{}, sandbox.URLs{}, err
	}
	b.mu.Lock()
	b.handles[sb.ID] = sb
	b.current = sb.ID
	b.mu.Unlock()
	urls, _ := sb.URLs(ctx)
	return sb.Info, urls, nil
}

func (b *backend) forget(id string) {
	b.mu.Lock()
	delete(b.handles, id)
	if b.current == id {
		b.current = ""
	}
	b.mu.Unlock()
}
