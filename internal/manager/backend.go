package manager

import "context"

// Backend runs sandbox workloads. Implementations keep all state with the
// workloads themselves so the manager can restart.
type Backend interface {
	Name() string
	Check(ctx context.Context) error
	// Create starts the workload; the sandbox may still be starting.
	Create(ctx context.Context, spec Spec) (*Sandbox, error)
	// Get returns ErrNotFound for unknown IDs.
	Get(ctx context.Context, id string) (*Sandbox, error)
	List(ctx context.Context) ([]*Sandbox, error)
	// Delete removes the workload and, unless keepWorkspace, its
	// workspace, also when the workload is already gone.
	Delete(ctx context.Context, id string, keepWorkspace bool) error
	// Pause stops the sandbox using as little as possible; Resume brings
	// it back. Docker freezes processes (memory kept, state "paused");
	// Kubernetes deletes the pod and keeps the workspace volume (state
	// "hibernated"). PauseKeepsMemory says which.
	Pause(ctx context.Context, id string) error
	PauseKeepsMemory() bool
	Resume(ctx context.Context, id string) error
}

// Spec is a validated sandbox to create.
type Spec struct {
	ID, Token, Image, Runtime string
	MemoryMB                  int64
	CPUs                      float64
	Env                       []string // KEY=value, includes SANDBOXD_TOKEN
	IdleTimeout               int
	OnIdle                    string
	Metadata                  map[string]string
}
