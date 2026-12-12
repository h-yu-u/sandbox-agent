CREATE TABLE orgs (
    id            text PRIMARY KEY,
    name          text NOT NULL,
    max_sandboxes int  NOT NULL DEFAULT 10,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
    id           text PRIMARY KEY,
    org_id       text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    name         text NOT NULL DEFAULT '',
    hash         bytea NOT NULL UNIQUE,      -- sha256 of the key; the key itself is never stored
    prefix       text NOT NULL,              -- first characters, to recognise a key in lists
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    revoked_at   timestamptz
);

CREATE TABLE nodes (
    name       text PRIMARY KEY,
    url        text NOT NULL,
    capacity   int  NOT NULL DEFAULT 0,
    running    int  NOT NULL DEFAULT 0,
    runtimes   text[] NOT NULL DEFAULT '{}',
    draining   boolean NOT NULL DEFAULT false,
    last_seen  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE templates (
    name        text PRIMARY KEY,
    image       text NOT NULL,
    runtime     text NOT NULL DEFAULT '',
    memory_mb   int  NOT NULL DEFAULT 0,
    cpus        double precision NOT NULL DEFAULT 0,
    env         jsonb NOT NULL DEFAULT '{}',
    description text NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sandboxes (
    id             text PRIMARY KEY,
    org_id         text NOT NULL REFERENCES orgs(id),
    node           text REFERENCES nodes(name),
    template       text NOT NULL DEFAULT '',
    image          text NOT NULL DEFAULT '',
    runtime        text NOT NULL DEFAULT '',
    memory_mb      int  NOT NULL DEFAULT 0,
    cpus           double precision NOT NULL DEFAULT 0,
    state          text NOT NULL,   -- creating | running | paused | stopped | lost | deleted | failed
    error          text NOT NULL DEFAULT '',
    idle_timeout_s int  NOT NULL,
    on_idle        text NOT NULL,
    metadata       jsonb NOT NULL DEFAULT '{}',
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    last_active    timestamptz NOT NULL DEFAULT now(),
    deleted_at     timestamptz
);
CREATE INDEX sandboxes_org_live ON sandboxes (org_id) WHERE deleted_at IS NULL;
CREATE INDEX sandboxes_node_live ON sandboxes (node) WHERE deleted_at IS NULL;

-- One row per period a sandbox was running; usage = sum of durations.
CREATE TABLE usage_periods (
    id         bigserial PRIMARY KEY,
    sandbox_id text NOT NULL REFERENCES sandboxes(id),
    org_id     text NOT NULL REFERENCES orgs(id),
    cpus       double precision NOT NULL,
    memory_mb  int NOT NULL,
    started_at timestamptz NOT NULL DEFAULT now(),
    ended_at   timestamptz
);
CREATE INDEX usage_open ON usage_periods (sandbox_id) WHERE ended_at IS NULL;
CREATE INDEX usage_org_time ON usage_periods (org_id, started_at);

CREATE TABLE audit_events (
    id         bigserial PRIMARY KEY,
    at         timestamptz NOT NULL DEFAULT now(),
    org_id     text,
    actor      text NOT NULL DEFAULT '',  -- api key id, "admin", "system" or "gateway"
    action     text NOT NULL,
    sandbox_id text,
    detail     jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_org_time ON audit_events (org_id, at DESC);
