CREATE TABLE IF NOT EXISTS feed_control (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled boolean NOT NULL DEFAULT true,
  updated_by text,
  updated_by_role varchar(20),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

INSERT INTO feed_control (id, enabled)
VALUES (1, true)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS feed_control_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enabled boolean NOT NULL,
  action varchar(40) NOT NULL,
  actor_id text NOT NULL,
  actor_role varchar(20) NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS feed_control_audit_created_idx
  ON feed_control_audit (created_at DESC);
