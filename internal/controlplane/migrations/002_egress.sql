-- Egress allowlists (NULL = inherit: sandbox -> org -> platform default)
ALTER TABLE orgs      ADD COLUMN egress_allow text[];
ALTER TABLE sandboxes ADD COLUMN egress_allow text[];

-- Upstream credentials injected by the egress proxy. Header values are
-- sealed with AES-GCM; they are never returned by the API.
CREATE TABLE credentials (
    org_id      text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    name        text NOT NULL,
    upstream    text NOT NULL,
    header_names text[] NOT NULL,
    sealed      bytea NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, name)
);
