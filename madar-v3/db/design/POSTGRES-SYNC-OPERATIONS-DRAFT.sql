-- MADAR V3 mobile sync, files, GPS, migration and operations draft.
-- No delivery, backup, update, or integration job is automatically enabled.

CREATE TABLE device_tokens (
  id UUID PRIMARY KEY,
  device_id UUID NOT NULL REFERENCES devices(id),
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  CHECK (expires_at > created_at)
);

CREATE TABLE device_approvals (
  id UUID PRIMARY KEY,
  device_id UUID NOT NULL REFERENCES devices(id),
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected', 'revoked')),
  actor_id UUID NOT NULL REFERENCES users(id),
  reason TEXT,
  decided_at TIMESTAMPTZ NOT NULL,
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE offline_leases (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id),
  device_id UUID NOT NULL REFERENCES devices(id),
  issued_by UUID NOT NULL REFERENCES users(id),
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  allowed_scope JSONB NOT NULL CHECK (jsonb_typeof(allowed_scope) = 'array'),
  revoked_at TIMESTAMPTZ,
  operation_id UUID NOT NULL UNIQUE,
  CHECK (expires_at > issued_at)
);

CREATE UNIQUE INDEX offline_leases_active_device_idx ON offline_leases(device_id) WHERE revoked_at IS NULL;

CREATE TABLE number_ranges (
  id UUID PRIMARY KEY,
  document_kind TEXT NOT NULL,
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  device_id UUID NOT NULL REFERENCES devices(id),
  first_number BIGINT NOT NULL CHECK (first_number > 0),
  last_number BIGINT NOT NULL CHECK (last_number >= first_number),
  allocated_by UUID NOT NULL REFERENCES users(id),
  allocated_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  UNIQUE (document_kind, year, device_id, first_number)
);

CREATE INDEX number_ranges_device_year_idx ON number_ranges(device_id, document_kind, year);

CREATE TABLE issued_numbers (
  id UUID PRIMARY KEY,
  range_id UUID NOT NULL REFERENCES number_ranges(id),
  document_kind TEXT NOT NULL,
  year INTEGER NOT NULL,
  number BIGINT NOT NULL,
  entity_id UUID,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'issued', 'cancelled', 'reconciled')),
  consumed_at TIMESTAMPTZ NOT NULL,
  operation_id UUID NOT NULL UNIQUE,
  UNIQUE (document_kind, year, number)
);

CREATE UNIQUE INDEX issued_numbers_entity_once_idx
  ON issued_numbers(entity_id) WHERE entity_id IS NOT NULL;

CREATE TABLE settings (
  id UUID PRIMARY KEY,
  scope TEXT NOT NULL,
  setting_key TEXT NOT NULL,
  value JSONB NOT NULL,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (scope, setting_key)
);

CREATE TABLE notifications (
  id UUID PRIMARY KEY,
  recipient_user_id UUID REFERENCES users(id),
  app_code TEXT,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL,
  read_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  operation_id UUID UNIQUE
);

CREATE INDEX notifications_user_time_idx ON notifications(recipient_user_id, created_at DESC);

CREATE TABLE device_actions (
  id UUID PRIMARY KEY,
  device_id UUID NOT NULL REFERENCES devices(id),
  action TEXT NOT NULL CHECK (action IN ('invalidate_cache', 'request_sync', 'disable_offline', 'update_available')),
  requested_by UUID NOT NULL REFERENCES users(id),
  requested_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'acknowledged', 'expired', 'cancelled')),
  acknowledged_at TIMESTAMPTZ,
  operation_id UUID NOT NULL UNIQUE,
  CHECK (expires_at > requested_at)
);

CREATE TABLE duty_sessions (
  id UUID PRIMARY KEY,
  employee_id UUID NOT NULL REFERENCES employees(id),
  device_id UUID NOT NULL REFERENCES devices(id),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'review')),
  start_event_id UUID NOT NULL UNIQUE,
  end_event_id UUID UNIQUE,
  started_offline BOOLEAN NOT NULL DEFAULT FALSE,
  closed_offline BOOLEAN NOT NULL DEFAULT FALSE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (ended_at IS NULL OR ended_at >= started_at),
  CHECK ((status = 'open' AND ended_at IS NULL) OR status <> 'open')
);

CREATE UNIQUE INDEX duty_sessions_one_open_employee_idx ON duty_sessions(employee_id) WHERE status = 'open';
CREATE INDEX duty_sessions_employee_start_idx ON duty_sessions(employee_id, started_at DESC);

CREATE TABLE gps_points (
  id UUID PRIMARY KEY,
  duty_session_id UUID NOT NULL REFERENCES duty_sessions(id),
  device_id UUID NOT NULL REFERENCES devices(id),
  event_id UUID NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  latitude NUMERIC(9,6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude NUMERIC(9,6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_meters NUMERIC(10,2) CHECK (accuracy_meters IS NULL OR accuracy_meters >= 0),
  source TEXT NOT NULL CHECK (source IN ('gps', 'network', 'manual_correction')),
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (device_id, event_id)
);

CREATE INDEX gps_points_session_time_idx ON gps_points(duty_session_id, observed_at);
CREATE INDEX gps_points_device_time_idx ON gps_points(device_id, observed_at DESC);

CREATE TABLE gps_receipts (
  id UUID PRIMARY KEY,
  device_id UUID NOT NULL REFERENCES devices(id),
  event_id UUID NOT NULL,
  point_id UUID REFERENCES gps_points(id),
  received_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('accepted', 'rejected', 'duplicate')),
  reject_reason TEXT,
  UNIQUE (device_id, event_id)
);

CREATE TABLE route_plans (
  id UUID PRIMARY KEY,
  duty_session_id UUID NOT NULL REFERENCES duty_sessions(id),
  service_date DATE NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  state TEXT NOT NULL CHECK (state IN ('draft', 'published', 'in_progress', 'completed', 'cancelled')),
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (duty_session_id, version)
);

CREATE TABLE route_stops (
  id UUID PRIMARY KEY,
  route_plan_id UUID NOT NULL REFERENCES route_plans(id),
  site_id UUID NOT NULL REFERENCES sites(id),
  display_position INTEGER NOT NULL CHECK (display_position >= 0),
  planned_from TIMESTAMPTZ,
  planned_to TIMESTAMPTZ,
  state TEXT NOT NULL CHECK (state IN ('pending', 'in_progress', 'completed', 'skipped')),
  UNIQUE (route_plan_id, display_position)
);

CREATE TABLE stop_machines (
  route_stop_id UUID NOT NULL REFERENCES route_stops(id),
  machine_id UUID NOT NULL REFERENCES machines(id),
  display_position INTEGER NOT NULL CHECK (display_position >= 0),
  PRIMARY KEY (route_stop_id, machine_id),
  UNIQUE (route_stop_id, display_position)
);

CREATE TABLE route_events (
  id UUID PRIMARY KEY,
  route_plan_id UUID NOT NULL REFERENCES route_plans(id),
  stop_id UUID REFERENCES route_stops(id),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('published', 'reordered', 'started', 'arrived', 'completed', 'skipped', 'reassigned')),
  actor_id UUID REFERENCES users(id),
  device_id UUID REFERENCES devices(id),
  occurred_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE gps_stops (
  id UUID PRIMARY KEY,
  duty_session_id UUID NOT NULL REFERENCES duty_sessions(id),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  latitude NUMERIC(9,6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude NUMERIC(9,6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  point_count INTEGER NOT NULL CHECK (point_count > 0),
  derivation_version TEXT NOT NULL,
  CHECK (ended_at >= started_at)
);

CREATE TABLE tracking_alerts (
  id UUID PRIMARY KEY,
  duty_session_id UUID NOT NULL REFERENCES duty_sessions(id),
  alert_kind TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  source_event_id UUID,
  detected_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'reviewed', 'dismissed', 'resolved')),
  reviewed_by UUID REFERENCES users(id),
  review_reason TEXT
);

CREATE TABLE file_versions (
  id UUID PRIMARY KEY,
  file_id UUID NOT NULL REFERENCES files(id),
  version INTEGER NOT NULL CHECK (version > 0),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size BIGINT NOT NULL CHECK (byte_size >= 0),
  created_at TIMESTAMPTZ NOT NULL,
  created_by UUID REFERENCES users(id),
  source_file_id UUID REFERENCES files(id),
  UNIQUE (file_id, version)
);

CREATE TABLE file_transfers (
  id UUID PRIMARY KEY,
  file_id UUID NOT NULL REFERENCES files(id),
  device_id UUID NOT NULL REFERENCES devices(id),
  direction TEXT NOT NULL CHECK (direction IN ('upload', 'download')),
  expected_sha256 TEXT NOT NULL CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
  expected_bytes BIGINT NOT NULL CHECK (expected_bytes >= 0),
  completed_bytes BIGINT NOT NULL DEFAULT 0 CHECK (completed_bytes >= 0),
  state TEXT NOT NULL CHECK (state IN ('pending', 'transferring', 'verified', 'failed', 'cancelled')),
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  operation_id UUID NOT NULL UNIQUE,
  CHECK (completed_bytes <= expected_bytes)
);

CREATE TABLE file_operations (
  id UUID PRIMARY KEY,
  file_id UUID NOT NULL REFERENCES files(id),
  operation_kind TEXT NOT NULL CHECK (operation_kind IN ('ingest', 'attach', 'detach', 'rotate', 'delete_request', 'restore', 'verify')),
  operation_id UUID NOT NULL UNIQUE,
  actor_id UUID REFERENCES users(id),
  occurred_at TIMESTAMPTZ NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
);

ALTER TABLE expenses
  ADD CONSTRAINT expenses_evidence_file_fk FOREIGN KEY (evidence_file_id) REFERENCES files(id);

CREATE TABLE schedules (
  id UUID PRIMARY KEY,
  schedule_key TEXT NOT NULL UNIQUE,
  timezone TEXT NOT NULL DEFAULT 'Africa/Cairo',
  event_type TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  schedule_spec TEXT NOT NULL,
  next_run_at TIMESTAMPTZ,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE migration_batches (
  id UUID PRIMARY KEY,
  source_system TEXT NOT NULL,
  source_schema_fingerprint TEXT NOT NULL,
  target_schema_version INTEGER NOT NULL,
  batch_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('planned', 'running', 'completed', 'partial', 'failed', 'rolled_back')),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id),
  notes TEXT
);

CREATE TABLE migration_batch_tables (
  batch_id UUID NOT NULL REFERENCES migration_batches(id),
  source_table TEXT NOT NULL,
  target_table TEXT,
  source_schema_fingerprint TEXT NOT NULL CHECK (source_schema_fingerprint ~ '^[0-9a-f]{64}$'),
  source_content_sha256 TEXT NOT NULL CHECK (source_content_sha256 ~ '^[0-9a-f]{64}$'),
  source_row_count INTEGER NOT NULL CHECK (source_row_count >= 0),
  imported_count INTEGER NOT NULL CHECK (imported_count >= 0),
  reused_count INTEGER NOT NULL CHECK (reused_count >= 0),
  issue_count INTEGER NOT NULL CHECK (issue_count >= 0),
  exception_counts JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(exception_counts) = 'object'),
  status TEXT NOT NULL CHECK (status IN ('completed', 'partial', 'unmapped', 'empty')),
  CHECK (imported_count + reused_count + issue_count = source_row_count),
  PRIMARY KEY (batch_id, source_table)
);

CREATE INDEX migration_batch_tables_target_idx ON migration_batch_tables(target_table, status);

CREATE TABLE source_id_map (
  id UUID PRIMARY KEY,
  source_system TEXT NOT NULL,
  source_table TEXT NOT NULL,
  old_id TEXT NOT NULL,
  new_id UUID NOT NULL,
  batch_id UUID NOT NULL REFERENCES migration_batches(id),
  mapped_at TIMESTAMPTZ NOT NULL,
  UNIQUE (source_system, source_table, old_id)
);

CREATE TABLE reconciliation_issues (
  id UUID PRIMARY KEY,
  batch_id UUID NOT NULL REFERENCES migration_batches(id),
  source_table TEXT NOT NULL,
  source_id TEXT,
  issue_code TEXT NOT NULL,
  redacted_evidence JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(redacted_evidence) = 'object'),
  proposed_resolution TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'accepted', 'rejected', 'resolved', 'deferred')),
  resolved_by UUID REFERENCES users(id),
  resolved_at TIMESTAMPTZ,
  UNIQUE (batch_id, source_table, source_id, issue_code)
);

CREATE TABLE storage_migration_journal (
  id UUID PRIMARY KEY,
  batch_id UUID NOT NULL REFERENCES migration_batches(id),
  file_id UUID REFERENCES files(id),
  source_key_hash TEXT NOT NULL,
  target_key TEXT,
  expected_sha256 TEXT,
  actual_sha256 TEXT,
  byte_size BIGINT CHECK (byte_size IS NULL OR byte_size >= 0),
  status TEXT NOT NULL CHECK (status IN ('planned', 'copied', 'verified', 'mismatch', 'missing', 'quarantined')),
  checked_at TIMESTAMPTZ,
  UNIQUE (batch_id, source_key_hash)
);

CREATE TABLE releases (
  id UUID PRIMARY KEY,
  app_code TEXT NOT NULL CHECK (app_code IN ('windows', 'rep-android', 'admin-android', 'web')),
  version_code BIGINT NOT NULL CHECK (version_code > 0),
  version_name TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  source_tree_dirty BOOLEAN NOT NULL,
  artifact_sha256 TEXT NOT NULL CHECK (artifact_sha256 ~ '^[0-9a-f]{64}$'),
  signer_certificate_sha256 TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft', 'test_available', 'withdrawn', 'superseded')),
  created_at TIMESTAMPTZ NOT NULL,
  created_by UUID REFERENCES users(id),
  UNIQUE (app_code, version_code)
);

CREATE TABLE release_targets (
  id UUID PRIMARY KEY,
  release_id UUID NOT NULL REFERENCES releases(id),
  platform TEXT NOT NULL,
  minimum_version_code BIGINT,
  maximum_version_code BIGINT,
  schema_version INTEGER NOT NULL,
  optional_update BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (release_id, platform)
);

CREATE TABLE diagnostics (
  id UUID PRIMARY KEY,
  user_id UUID REFERENCES users(id),
  device_id UUID REFERENCES devices(id),
  app_code TEXT NOT NULL,
  report_uuid UUID NOT NULL UNIQUE,
  category TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  redacted_payload JSONB NOT NULL CHECK (jsonb_typeof(redacted_payload) = 'object'),
  status TEXT NOT NULL CHECK (status IN ('new', 'reviewing', 'resolved', 'archived')),
  created_at TIMESTAMPTZ NOT NULL,
  archived_at TIMESTAMPTZ
);

CREATE TABLE health_samples (
  id UUID PRIMARY KEY,
  component TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('healthy', 'degraded', 'unavailable', 'unknown')),
  observed_at TIMESTAMPTZ NOT NULL,
  duration_ms BIGINT CHECK (duration_ms IS NULL OR duration_ms >= 0),
  value_piasters BIGINT,
  counters JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counters) = 'object'),
  detail_code TEXT
);

CREATE INDEX health_samples_component_time_idx ON health_samples(component, observed_at DESC);

CREATE TABLE incident_reports (
  id UUID PRIMARY KEY,
  report_uuid UUID NOT NULL UNIQUE,
  reporter_user_id UUID REFERENCES users(id),
  device_id UUID REFERENCES devices(id),
  category TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  description TEXT NOT NULL,
  screen_name TEXT,
  app_version TEXT,
  redacted_logs JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(redacted_logs) = 'array'),
  status TEXT NOT NULL CHECK (status IN ('new', 'reviewing', 'resolved', 'archived')),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE incident_report_events (
  id UUID PRIMARY KEY,
  incident_report_id UUID NOT NULL REFERENCES incident_reports(id),
  actor_id UUID REFERENCES users(id),
  event_type TEXT NOT NULL,
  old_values JSONB,
  new_values JSONB,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE operations_events (
  event_id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  occurred_at TIMESTAMPTZ NOT NULL,
  publication_key TEXT UNIQUE,
  created_by UUID REFERENCES users(id)
);

CREATE TABLE event_outbox (
  publication_key TEXT PRIMARY KEY,
  event_id UUID NOT NULL REFERENCES operations_events(event_id),
  state TEXT NOT NULL CHECK (state IN ('queued_local', 'suppressed', 'delivered_local', 'failed_local')),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE event_delivery_history (
  event_id UUID PRIMARY KEY REFERENCES operations_events(event_id),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  last_error_code TEXT,
  updated_at TIMESTAMPTZ NOT NULL,
  imported_as_history BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE backup_runs (
  id UUID PRIMARY KEY,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('database', 'file_manifest', 'recovery_bundle')),
  target_label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('planned', 'running', 'succeeded', 'failed', 'verified', 'quarantined')),
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  byte_size BIGINT CHECK (byte_size IS NULL OR byte_size >= 0),
  artifact_sha256 TEXT,
  error_code TEXT,
  initiated_by UUID REFERENCES users(id),
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE restore_tests (
  id UUID PRIMARY KEY,
  backup_run_id UUID NOT NULL REFERENCES backup_runs(id),
  isolation_label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('planned', 'running', 'succeeded', 'failed', 'quarantined')),
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  restored_schema_version INTEGER,
  manifest_sha256 TEXT,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object')
);

CREATE TABLE schedule_runs (
  id UUID PRIMARY KEY,
  schedule_id UUID NOT NULL REFERENCES schedules(id),
  state TEXT NOT NULL CHECK (state IN ('planned', 'running', 'succeeded', 'failed', 'suppressed')),
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  event_id UUID REFERENCES operations_events(event_id),
  detail_code TEXT,
  operation_id UUID NOT NULL UNIQUE
);

