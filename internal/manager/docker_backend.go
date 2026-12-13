package manager

import (
	"context"
	"errors"
	"fmt"
	"net"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/docker"
)

// dockerBackend runs each sandbox as a container with a named volume.
type dockerBackend struct {
	cfg Config
	d   *docker.Client
}

func (b *dockerBackend) Name() string { return "docker" }

// PauseKeepsMemory: yes, docker pause freezes the processes.
func (b *dockerBackend) PauseKeepsMemory() bool { return true }

func (b *dockerBackend) Check(ctx context.Context) error {
	runtimes, err := b.d.Info(ctx)
	if err != nil {
		return fmt.Errorf("docker not reachable: %w", err)
	}
	for _, r := range b.cfg.AllowRuntimes {
		if !slices.Contains(runtimes, r) {
			return fmt.Errorf("docker runtime %q is not installed (have %v); install gVisor (runsc install) or set --runtime runc for local development", r, runtimes)
		}
	}
	ok, err := b.d.ImageExists(ctx, b.cfg.Image)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("sandbox image %q not found; build it with `make image`", b.cfg.Image)
	}
	return nil
}

func (b *dockerBackend) Create(ctx context.Context, sp Spec) (*Sandbox, error) {
	id := sp.ID
	labels := map[string]string{
		labelManaged: "true", labelID: id, labelToken: sp.Token,
		labelTimeout: strconv.Itoa(sp.IdleTimeout), labelOnIdle: sp.OnIdle,
	}
	for k, v := range sp.Metadata {
		labels[labelMeta+k] = v
	}
	if err := b.d.CreateVolume(ctx, volumeName(id), map[string]string{labelManaged: "true", labelID: id}); err != nil {
		return nil, fmt.Errorf("create workspace volume: %w", err)
	}
	pids := b.cfg.PidsLimit
	host := docker.HostConfig{
		Runtime:      sp.Runtime,
		PortBindings: map[string][]docker.PortBinding{sandboxdPort: {{HostIP: b.cfg.BindHost, HostPort: ""}}},
		Mounts:       []docker.Mount{{Type: "volume", Source: volumeName(id), Target: "/workspace"}},
		Memory:       sp.MemoryMB << 20,
		MemorySwap:   sp.MemoryMB << 20, // no swap
		NanoCPUs:     int64(sp.CPUs * 1e9),
		PidsLimit:    &pids,
		ShmSize:      b.cfg.ShmMB << 20,
		// The agent may sudo (apt-get install), so supervisord and sudo need
		// SETUID/SETGID; everything else is dropped. Never --privileged, never
		// the Docker socket. gVisor is the real boundary.
		CapDrop:     []string{"ALL"},
		CapAdd:      sandboxCaps,
		NetworkMode: b.cfg.Network,
	}
	if b.cfg.EgressProxy != "" {
		host.PortBindings = nil // reached on the internal network instead
	}
	cid, err := b.d.CreateContainer(ctx, containerName(id), docker.ContainerConfig{
		Image: sp.Image, Env: sp.Env, Labels: labels, Hostname: "sandbox",
		ExposedPorts: map[string]struct{}{sandboxdPort: {}},
	}, host)
	if err != nil {
		_ = b.d.RemoveVolume(context.WithoutCancel(ctx), volumeName(id))
		return nil, fmt.Errorf("create container: %w", err)
	}
	if err := b.d.StartContainer(ctx, cid); err != nil {
		bg := context.WithoutCancel(ctx)
		_ = b.d.RemoveContainer(bg, cid, true)
		_ = b.d.RemoveVolume(bg, volumeName(id))
		return nil, fmt.Errorf("start container: %w", err)
	}
	return b.Get(ctx, id)
}

// sandboxCaps are the capabilities a sandbox keeps (all others dropped).
var sandboxCaps = []string{"CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "SETUID", "SETGID", "KILL", "NET_BIND_SERVICE", "AUDIT_WRITE"}

func (b *dockerBackend) fromContainer(c *docker.ContainerJSON) *Sandbox {
	l := c.Config.Labels
	sb := &Sandbox{
		ID: l[labelID], Image: c.Config.Image, Runtime: c.HostConfig.Runtime, Token: l[labelToken],
		OnIdle: l[labelOnIdle], ref: c.ID,
	}
	sb.IdleTimeout, _ = strconv.Atoi(l[labelTimeout])
	sb.CreatedAt, _ = time.Parse(time.RFC3339Nano, c.Created)
	for k, v := range l {
		if strings.HasPrefix(k, labelMeta) {
			if sb.Metadata == nil {
				sb.Metadata = map[string]string{}
			}
			sb.Metadata[strings.TrimPrefix(k, labelMeta)] = v
		}
	}
	switch {
	case c.State.Paused:
		sb.State = "paused"
	case c.State.Running:
		sb.State = "running"
		if c.State.Health != nil && c.State.Health.Status == "starting" {
			sb.State = "starting"
		}
	default:
		sb.State = "stopped"
	}
	if p := c.NetworkSettings.Ports[sandboxdPort]; len(p) > 0 && p[0].HostPort != "" {
		hostIP := p[0].HostIP
		if hostIP == "" || hostIP == "0.0.0.0" || hostIP == "::" {
			hostIP = "127.0.0.1"
		}
		sb.SandboxdURL = "http://" + net.JoinHostPort(hostIP, p[0].HostPort)
	} else if n, ok := c.NetworkSettings.Networks[b.cfg.Network]; ok && n.IPAddress != "" {
		sb.SandboxdURL = "http://" + net.JoinHostPort(n.IPAddress, strings.TrimSuffix(sandboxdPort, "/tcp"))
	}
	return sb
}

func (b *dockerBackend) Get(ctx context.Context, id string) (*Sandbox, error) {
	c, err := b.d.InspectContainer(ctx, containerName(id))
	if docker.IsNotFound(err) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if c.Config.Labels[labelManaged] != "true" || c.Config.Labels[labelID] != id {
		return nil, ErrNotFound
	}
	return b.fromContainer(c), nil
}

func (b *dockerBackend) List(ctx context.Context) ([]*Sandbox, error) {
	cs, err := b.d.ListContainers(ctx, map[string]string{labelManaged: "true"})
	if err != nil {
		return nil, err
	}
	out := make([]*Sandbox, 0, len(cs))
	for _, c := range cs {
		sb, err := b.Get(ctx, c.Labels[labelID])
		if err != nil {
			continue // removed meanwhile
		}
		out = append(out, sb)
	}
	return out, nil
}

func (b *dockerBackend) Delete(ctx context.Context, id string, keepWorkspace bool) error {
	sb, err := b.Get(ctx, id)
	if errors.Is(err, ErrNotFound) && !keepWorkspace {
		// The container is already gone; still remove its workspace.
		if verr := b.d.RemoveVolume(ctx, volumeName(id)); verr == nil {
			return nil
		}
		return err
	}
	if err != nil {
		return err
	}
	if err := b.d.RemoveContainer(ctx, sb.ref, true); err != nil && !docker.IsNotFound(err) {
		return err
	}
	if !keepWorkspace {
		if err := b.d.RemoveVolume(ctx, volumeName(id)); err != nil && !docker.IsNotFound(err) {
			return fmt.Errorf("remove workspace volume: %w", err)
		}
	}
	return nil
}

func (b *dockerBackend) Pause(ctx context.Context, id string) error {
	return b.d.PauseContainer(ctx, containerName(id))
}

func (b *dockerBackend) Resume(ctx context.Context, id string) error {
	sb, err := b.Get(ctx, id)
	if err != nil {
		return err
	}
	if sb.State == "paused" {
		return b.d.UnpauseContainer(ctx, sb.ref)
	}
	return b.d.StartContainer(ctx, sb.ref)
}
