-- MADAR V2 — PostgreSQL Schema for Neon
-- Translated from schema.sql with PostgreSQL-compatible types and dependency ordering.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  username CITEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'supervisor', 'sales', 'operations', 'purchasing', 'finance', 'accountant', 'rep')),
  clerk_user_id TEXT UNIQUE,
  email TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  assigned_regions_json TEXT NOT NULL DEFAULT '[]',
  can_self_approve_visits INTEGER NOT NULL DEFAULT 0 CHECK (can_self_approve_visits IN (0, 1)),
  is_online INTEGER NOT NULL DEFAULT 0 CHECK (is_online IN (0, 1)),
  last_location_json TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_expiry
  ON sessions(user_id, expires_at);

CREATE TABLE IF NOT EXISTS native_device_sessions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  device_id TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT
);

CREATE TABLE IF NOT EXISTS employees (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  department TEXT NOT NULL CHECK (department IN ('Maintenance', 'Workshop', 'Warehouse', 'Finance', 'Administration')),
  department_label TEXT,
  job_title TEXT,
  phone TEXT,
  national_id TEXT,
  base_salary_cents BIGINT NOT NULL DEFAULT 0 CHECK (base_salary_cents >= 0),
  can_login INTEGER NOT NULL DEFAULT 0 CHECK (can_login IN (0, 1)),
  user_id BIGINT UNIQUE REFERENCES users(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS clients (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  name_ar TEXT,
  name_en TEXT,
  contact_name TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  notes TEXT,
  primary_color TEXT,
  secondary_color TEXT,
  logo_path TEXT,
  storage_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS machines (
  id BIGSERIAL PRIMARY KEY,
  code CITEXT NOT NULL UNIQUE,
  name_ar TEXT NOT NULL,
  name_en TEXT,
  area TEXT NOT NULL,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  is_location_locked INTEGER NOT NULL DEFAULT 0 CHECK (is_location_locked IN (0, 1)),
  geofence_radius_meters INTEGER NOT NULL DEFAULT 50 CHECK (geofence_radius_meters BETWEEN 1 AND 10000),
  area_name TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS client_machines (
  client_id BIGINT NOT NULL REFERENCES clients(id),
  machine_id BIGINT NOT NULL REFERENCES machines(id),
  site_area TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, machine_id)
);

CREATE TABLE IF NOT EXISTS maintenance_orders (
  id BIGSERIAL PRIMARY KEY,
  order_code TEXT NOT NULL UNIQUE,
  client_id BIGINT NOT NULL REFERENCES clients(id),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'review', 'archived')),
  notes TEXT,
  warranty_period_months INTEGER NOT NULL DEFAULT 3 CHECK (warranty_period_months IN (3, 6)),
  petty_cash_disbursed_cents BIGINT NOT NULL DEFAULT 0 CHECK (petty_cash_disbursed_cents >= 0),
  actual_expenses_cents BIGINT NOT NULL DEFAULT 0 CHECK (actual_expenses_cents >= 0),
  petty_cash_refund_cents BIGINT NOT NULL DEFAULT 0 CHECK (petty_cash_refund_cents >= 0),
  archived_at TIMESTAMPTZ,
  archived_by BIGINT REFERENCES users(id),
  created_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS maintenance_order_technicians (
  order_id BIGINT NOT NULL REFERENCES maintenance_orders(id) ON DELETE CASCADE,
  employee_id BIGINT NOT NULL REFERENCES employees(id),
  PRIMARY KEY (order_id, employee_id)
);

CREATE TABLE IF NOT EXISTS maintenance_cards (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES maintenance_orders(id) ON DELETE CASCADE,
  machine_id BIGINT NOT NULL REFERENCES machines(id),
  before_photos_json TEXT NOT NULL DEFAULT '[]',
  after_photos_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'excluded')),
  notes TEXT,
  reason_ids_json TEXT NOT NULL DEFAULT '[]',
  archived_at TIMESTAMPTZ,
  archived_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS cib_public_sites (
  id BIGSERIAL PRIMARY KEY,
  external_id TEXT,
  source TEXT NOT NULL DEFAULT 'cib_official',
  site_type TEXT NOT NULL DEFAULT 'atm' CHECK (site_type IN ('atm', 'branch')),
  name_ar TEXT NOT NULL,
  name_en TEXT,
  governorate TEXT,
  address TEXT,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cib_public_sites_external
  ON cib_public_sites(source, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_cib_public_sites_coords
  ON cib_public_sites(name_ar, latitude, longitude);

CREATE TABLE IF NOT EXISTS cib_site_machine_links (
  id BIGSERIAL PRIMARY KEY,
  site_id BIGINT NOT NULL REFERENCES cib_public_sites(id) ON DELETE CASCADE,
  machine_id BIGINT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  match_method TEXT NOT NULL DEFAULT 'manual' CHECK (match_method IN ('external_id', 'suggested_accepted', 'manual')),
  created_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(site_id, machine_id)
);

CREATE TABLE IF NOT EXISTS rep_visits (
  id BIGSERIAL PRIMARY KEY,
  visit_uuid TEXT NOT NULL UNIQUE,
  rep_user_id BIGINT NOT NULL REFERENCES users(id),
  order_id BIGINT REFERENCES maintenance_orders(id) ON DELETE SET NULL,
  card_id BIGINT REFERENCES maintenance_cards(id) ON DELETE SET NULL,
  machine_id BIGINT REFERENCES machines(id) ON DELETE SET NULL,
  order_code TEXT NOT NULL,
  machine_code TEXT NOT NULL,
  region_name TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL CHECK (char_length(payload_sha256) = 64),
  status TEXT NOT NULL CHECK (status IN ('receiving', 'completed', 'failed')),
  machine_condition TEXT NOT NULL DEFAULT 'working'
    CHECK (machine_condition IN ('working', 'faulty', 'preventive_maintenance')),
  reason_ids_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  captured_at TIMESTAMPTZ NOT NULL,
  before_captured_at TIMESTAMPTZ,
  after_captured_at TIMESTAMPTZ,
  location_json TEXT,
  staging_path TEXT NOT NULL,
  final_path TEXT NOT NULL,
  before_path TEXT,
  after_path TEXT,
  failure_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_rep_visits_rep_status_created
  ON rep_visits(rep_user_id, status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_rep_visits_card_created
  ON rep_visits(card_id, created_at, id);

CREATE TABLE IF NOT EXISTS rep_visit_reviews (
  visit_id BIGINT PRIMARY KEY REFERENCES rep_visits(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'reshoot')),
  review_note TEXT,
  reviewed_by BIGINT REFERENCES users(id),
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rep_visit_reviews_status_created
  ON rep_visit_reviews(status, created_at, visit_id);

CREATE TABLE IF NOT EXISTS rep_duty_sessions (
  id BIGSERIAL PRIMARY KEY,
  rep_user_id BIGINT NOT NULL REFERENCES users(id),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  start_location_json TEXT,
  end_location_json TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_rep_duty_sessions_one_active
  ON rep_duty_sessions(rep_user_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_rep_duty_sessions_rep_started
  ON rep_duty_sessions(rep_user_id, started_at, ended_at);

CREATE TABLE IF NOT EXISTS rep_location_points (
  id BIGSERIAL PRIMARY KEY,
  rep_user_id BIGINT NOT NULL REFERENCES users(id),
  duty_session_id BIGINT REFERENCES rep_duty_sessions(id),
  latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy DOUBLE PRECISION NOT NULL CHECK (accuracy >= 0 AND accuracy <= 100000),
  captured_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (rep_user_id, captured_at)
);

CREATE INDEX IF NOT EXISTS idx_rep_location_points_rep_captured
  ON rep_location_points(rep_user_id, captured_at, id);

CREATE TABLE IF NOT EXISTS rep_location_breadcrumbs (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  duty_session_id BIGINT REFERENCES rep_duty_sessions(id),
  work_date TEXT NOT NULL,
  latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (accuracy >= 0 AND accuracy <= 100000),
  speed DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (speed >= 0),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_stop INTEGER NOT NULL DEFAULT 0 CHECK (is_stop IN (0, 1)),
  stop_duration_minutes INTEGER NOT NULL DEFAULT 0 CHECK (stop_duration_minutes >= 0),
  stop_name TEXT,
  stop_arrived_at TIMESTAMPTZ,
  stop_departed_at TIMESTAMPTZ,
  UNIQUE (user_id, recorded_at)
);

CREATE INDEX IF NOT EXISTS idx_rep_breadcrumbs_user_date
  ON rep_location_breadcrumbs(user_id, work_date, recorded_at, id);

CREATE TABLE IF NOT EXISTS product_quotations (
  id BIGSERIAL PRIMARY KEY,
  quotation_code TEXT NOT NULL UNIQUE,
  client_id BIGINT NOT NULL REFERENCES clients(id),
  title TEXT NOT NULL,
  product_type TEXT NOT NULL CHECK (product_type IN ('channel_letters', 'banner_flex', 'cladding_facade', 'custom_signage')),
  specifications_json TEXT NOT NULL DEFAULT '{}',
  target_margin DOUBLE PRECISION NOT NULL DEFAULT 0.25 CHECK (target_margin >= 0 AND target_margin < 1.0),
  estimated_cost_cents BIGINT NOT NULL DEFAULT 0 CHECK (estimated_cost_cents >= 0),
  net_sale_price_cents BIGINT NOT NULL DEFAULT 0 CHECK (net_sale_price_cents >= 0),
  tax_cents BIGINT NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'converted_to_order')),
  approved_by BIGINT REFERENCES users(id),
  approved_at TIMESTAMPTZ,
  estimate_started_at TIMESTAMPTZ,
  created_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS quotation_snapshots (
  id BIGSERIAL PRIMARY KEY,
  quotation_id BIGINT NOT NULL REFERENCES product_quotations(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL DEFAULT 1,
  snapshot_payload_json TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(quotation_id, version_number)
);

CREATE TABLE IF NOT EXISTS materials (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  specification TEXT,
  unit TEXT NOT NULL,
  stock DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (stock >= 0),
  reserved_stock DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (reserved_stock >= 0),
  min_stock DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
  unit_cost_cents BIGINT NOT NULL DEFAULT 0 CHECK (unit_cost_cents >= 0),
  weighted_average_cost_cents BIGINT NOT NULL DEFAULT 0 CHECK (weighted_average_cost_cents >= 0),
  replacement_cost_cents BIGINT NOT NULL DEFAULT 0 CHECK (replacement_cost_cents >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS workshop_orders (
  id BIGSERIAL PRIMARY KEY,
  order_code TEXT NOT NULL UNIQUE,
  client_id BIGINT NOT NULL REFERENCES clients(id),
  quotation_id BIGINT REFERENCES product_quotations(id),
  product_name TEXT NOT NULL,
  description TEXT,
  machine_type TEXT NOT NULL CHECK (machine_type IN ('cnc_router', 'laser', 'both', 'manual')),
  status TEXT NOT NULL DEFAULT 'in_production' CHECK (status IN ('in_production', 'ready', 'delivered_archived')),
  target_delivery_date TEXT,
  sale_price_cents BIGINT NOT NULL DEFAULT 0 CHECK (sale_price_cents >= 0),
  sales_invoice_id BIGINT,
  delivered_at TIMESTAMPTZ,
  created_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS workshop_order_technicians (
  order_id BIGINT NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
  employee_id BIGINT NOT NULL REFERENCES employees(id),
  PRIMARY KEY (order_id, employee_id)
);

CREATE TABLE IF NOT EXISTS workshop_design_files (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL,
  stored_path TEXT NOT NULL,
  extension TEXT NOT NULL CHECK (extension IN ('.dxf', '.cdr', '.ai', '.pdf')),
  byte_size BIGINT NOT NULL CHECK (byte_size >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS secondary_warehouse_offcuts (
  id BIGSERIAL PRIMARY KEY,
  material_id BIGINT REFERENCES materials(id),
  name TEXT NOT NULL,
  dimensions TEXT NOT NULL,
  quantity DOUBLE PRECISION NOT NULL CHECK (quantity > 0),
  unit TEXT NOT NULL,
  unit_cost_cents BIGINT NOT NULL DEFAULT 0 CHECK (unit_cost_cents >= 0),
  origin_workshop_order_id BIGINT REFERENCES workshop_orders(id),
  status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'consumed', 'scrapped_sold', 'variance_lost')),
  notes TEXT,
  tag_code TEXT,
  material_kind TEXT NOT NULL DEFAULT 'unknown' CHECK (material_kind IN ('sheet', 'profile', 'unknown')),
  length_mm INTEGER CHECK (length_mm IS NULL OR length_mm > 0),
  width_mm INTEGER CHECK (width_mm IS NULL OR width_mm > 0),
  section_width_mm INTEGER CHECK (section_width_mm IS NULL OR section_width_mm > 0),
  section_height_mm INTEGER CHECK (section_height_mm IS NULL OR section_height_mm > 0),
  thickness_microns INTEGER CHECK (thickness_microns IS NULL OR thickness_microns >= 0),
  color TEXT,
  valuation_status TEXT NOT NULL DEFAULT 'review_required' CHECK (valuation_status IN ('documented', 'review_required')),
  valuation_reason TEXT,
  parent_offcut_id BIGINT REFERENCES secondary_warehouse_offcuts(id),
  source_design_file_id BIGINT REFERENCES workshop_design_files(id),
  source_cut_snapshot_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inventory_movements (
  id BIGSERIAL PRIMARY KEY,
  material_id BIGINT REFERENCES materials(id),
  offcut_id BIGINT REFERENCES secondary_warehouse_offcuts(id),
  kind TEXT NOT NULL CHECK (kind IN ('purchase', 'issue', 'offcut_return', 'scrap_sale', 'variance_gain', 'variance_loss', 'return')),
  quantity DOUBLE PRECISION NOT NULL CHECK (quantity > 0),
  warehouse TEXT NOT NULL CHECK (warehouse IN ('main', 'secondary')),
  unit_cost_cents BIGINT,
  reference TEXT,
  source_type TEXT CHECK (source_type IN ('workshop_order', 'maintenance_custody', 'manual', 'stock_count')),
  source_id BIGINT,
  notes TEXT,
  created_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (material_id IS NOT NULL OR offcut_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS inventory_reservations (
  id BIGSERIAL PRIMARY KEY,
  workshop_order_id BIGINT NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
  material_id BIGINT REFERENCES materials(id),
  offcut_id BIGINT REFERENCES secondary_warehouse_offcuts(id),
  warehouse TEXT NOT NULL CHECK (warehouse IN ('main', 'secondary')),
  reserved_quantity DOUBLE PRECISION NOT NULL CHECK (reserved_quantity > 0),
  design_file_id BIGINT REFERENCES workshop_design_files(id),
  cut_snapshot_id BIGINT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'fulfilled', 'released')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (material_id IS NOT NULL OR offcut_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS workshop_stage_logs (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
  employee_id BIGINT NOT NULL REFERENCES employees(id),
  stage_name TEXT NOT NULL CHECK (stage_name IN ('design_cam', 'cnc_laser', 'bending_assembly', 'wiring_led', 'finishing', 'qa_inspection', 'site_installation')),
  action TEXT NOT NULL CHECK (action IN ('start', 'pause', 'complete')),
  duration_minutes INTEGER NOT NULL DEFAULT 0 CHECK (duration_minutes >= 0),
  technician_hourly_rate_cents BIGINT NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workshop_overhead_rates (
  id BIGSERIAL PRIMARY KEY,
  year_month TEXT NOT NULL UNIQUE,
  hourly_rate_cents BIGINT NOT NULL CHECK (hourly_rate_cents >= 0),
  rent_allocation_cents BIGINT NOT NULL DEFAULT 0 CHECK (rent_allocation_cents >= 0),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workshop_overhead_rates_month
  ON workshop_overhead_rates(year_month);

CREATE TABLE IF NOT EXISTS workshop_quality_inspections (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
  inspector_user_id BIGINT NOT NULL REFERENCES users(id),
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rework_required')),
  defect_category TEXT,
  notes TEXT,
  photo_paths_json TEXT NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stock_count_sessions (
  id BIGSERIAL PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reconciled')),
  notes TEXT,
  started_by BIGINT REFERENCES users(id),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_by BIGINT REFERENCES users(id),
  closed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS stock_count_lines (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES stock_count_sessions(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('main', 'offcut')),
  material_id BIGINT REFERENCES materials(id),
  offcut_id BIGINT REFERENCES secondary_warehouse_offcuts(id),
  snapshot_quantity DOUBLE PRECISION NOT NULL CHECK (snapshot_quantity >= 0),
  system_quantity_at_reconcile DOUBLE PRECISION CHECK (system_quantity_at_reconcile >= 0),
  counted_quantity DOUBLE PRECISION CHECK (counted_quantity >= 0),
  variance_quantity DOUBLE PRECISION,
  CHECK (
    (item_type = 'main' AND material_id IS NOT NULL AND offcut_id IS NULL)
    OR (item_type = 'offcut' AND material_id IS NULL AND offcut_id IS NOT NULL)
  ),
  UNIQUE (session_id, material_id),
  UNIQUE (session_id, offcut_id)
);

CREATE TABLE IF NOT EXISTS purchase_requests (
  id BIGSERIAL PRIMARY KEY,
  request_code TEXT NOT NULL UNIQUE,
  workshop_order_id BIGINT REFERENCES workshop_orders(id) ON DELETE CASCADE,
  material_id BIGINT NOT NULL REFERENCES materials(id),
  requested_quantity DOUBLE PRECISION NOT NULL CHECK (requested_quantity > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'converted_to_po', 'canceled')),
  notes TEXT,
  created_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id BIGSERIAL PRIMARY KEY,
  po_code TEXT NOT NULL UNIQUE,
  supplier TEXT NOT NULL,
  workshop_order_id BIGINT REFERENCES workshop_orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'partially_received', 'received', 'canceled')),
  approved_by BIGINT REFERENCES users(id),
  approved_at TIMESTAMPTZ,
  expected_date TEXT,
  total_cents BIGINT NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  notes TEXT,
  created_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id BIGSERIAL PRIMARY KEY,
  purchase_order_id BIGINT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  material_id BIGINT NOT NULL REFERENCES materials(id),
  purchase_request_id BIGINT REFERENCES purchase_requests(id),
  quantity DOUBLE PRECISION NOT NULL CHECK (quantity > 0),
  unit_cost_cents BIGINT NOT NULL CHECK (unit_cost_cents >= 0),
  line_total_cents BIGINT NOT NULL CHECK (line_total_cents >= 0),
  received_quantity DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (received_quantity >= 0)
);

CREATE TABLE IF NOT EXISTS goods_receipts (
  id BIGSERIAL PRIMARY KEY,
  receipt_code TEXT NOT NULL UNIQUE,
  purchase_order_id BIGINT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('draft', 'confirmed', 'canceled')),
  received_by BIGINT REFERENCES users(id),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notes TEXT
);

CREATE TABLE IF NOT EXISTS goods_receipt_items (
  id BIGSERIAL PRIMARY KEY,
  goods_receipt_id BIGINT NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
  po_item_id BIGINT NOT NULL REFERENCES purchase_order_items(id),
  material_id BIGINT NOT NULL REFERENCES materials(id),
  quantity_received DOUBLE PRECISION NOT NULL CHECK (quantity_received >= 0),
  quantity_accepted DOUBLE PRECISION NOT NULL CHECK (quantity_accepted >= 0),
  quantity_rejected DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (quantity_rejected >= 0),
  warehouse TEXT NOT NULL DEFAULT 'main' CHECK (warehouse IN ('main', 'secondary')),
  inventory_movement_id BIGINT REFERENCES inventory_movements(id)
);

CREATE TABLE IF NOT EXISTS invoices (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('sales', 'purchase', 'other_expense')),
  client_id BIGINT REFERENCES clients(id),
  workshop_order_id BIGINT REFERENCES workshop_orders(id),
  purchase_order_id BIGINT REFERENCES purchase_orders(id),
  goods_receipt_id BIGINT REFERENCES goods_receipts(id),
  supplier TEXT,
  employee_id BIGINT REFERENCES employees(id),
  subtotal_cents BIGINT NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  tax_cents BIGINT NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  total_cents BIGINT NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  paid_total_cents BIGINT NOT NULL DEFAULT 0 CHECK (paid_total_cents >= 0),
  remaining_cents BIGINT NOT NULL DEFAULT 0 CHECK (remaining_cents >= 0),
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'partial', 'paid')),
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'corrected', 'void')),
  notes TEXT,
  created_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'fk_workshop_orders_sales_invoice'
  ) THEN
    ALTER TABLE workshop_orders
      ADD CONSTRAINT fk_workshop_orders_sales_invoice
      FOREIGN KEY (sales_invoice_id) REFERENCES invoices(id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS invoice_items (
  id BIGSERIAL PRIMARY KEY,
  invoice_id BIGINT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  material_id BIGINT NOT NULL REFERENCES materials(id),
  material_code TEXT NOT NULL,
  material_name TEXT NOT NULL,
  unit TEXT NOT NULL,
  quantity DOUBLE PRECISION NOT NULL CHECK (quantity > 0),
  unit_cost_cents BIGINT NOT NULL CHECK (unit_cost_cents >= 0),
  line_total_cents BIGINT NOT NULL CHECK (line_total_cents >= 0),
  UNIQUE (invoice_id, line_number)
);

CREATE TABLE IF NOT EXISTS treasury_entries (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  category TEXT NOT NULL,
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  invoice_id BIGINT REFERENCES invoices(id),
  maintenance_order_id BIGINT REFERENCES maintenance_orders(id),
  employee_id BIGINT REFERENCES employees(id),
  reference TEXT,
  notes TEXT,
  created_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workshop_service_expense_links (
  id BIGSERIAL PRIMARY KEY,
  workshop_order_id BIGINT NOT NULL REFERENCES workshop_orders(id),
  treasury_entry_id BIGINT NOT NULL REFERENCES treasury_entries(id),
  category TEXT NOT NULL CHECK (category IN ('finishing', 'transport', 'installation')),
  linked_by BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reversed_at TIMESTAMPTZ,
  reversed_by BIGINT REFERENCES users(id),
  reversal_reason TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workshop_service_expense_links_active_entry
  ON workshop_service_expense_links(treasury_entry_id) WHERE reversed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_workshop_service_expense_links_order
  ON workshop_service_expense_links(workshop_order_id, category, created_at);

CREATE TABLE IF NOT EXISTS workshop_service_no_expense_confirmations (
  id BIGSERIAL PRIMARY KEY,
  workshop_order_id BIGINT NOT NULL REFERENCES workshop_orders(id),
  category TEXT NOT NULL CHECK (category IN ('finishing', 'transport', 'installation')),
  confirmed_by BIGINT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by BIGINT REFERENCES users(id),
  revocation_reason TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workshop_service_no_expense_active
  ON workshop_service_no_expense_confirmations(workshop_order_id, category) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS workshop_service_expense_operations (
  operation_id TEXT PRIMARY KEY,
  actor_id BIGINT NOT NULL REFERENCES users(id),
  operation_type TEXT NOT NULL CHECK (operation_type IN ('create_expense', 'link_existing', 'confirm_no_expense', 'reverse_link', 'revoke_no_expense')),
  workshop_order_id BIGINT NOT NULL REFERENCES workshop_orders(id),
  payload_sha256 TEXT NOT NULL CHECK (char_length(payload_sha256) = 64),
  response_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  actor_id BIGINT REFERENCES users(id),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id BIGINT NOT NULL,
  old_values_json TEXT,
  new_values_json TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_employees_department_active ON employees(department, active);
CREATE INDEX IF NOT EXISTS idx_maintenance_orders_client ON maintenance_orders(client_id);
CREATE INDEX IF NOT EXISTS idx_maintenance_orders_status ON maintenance_orders(status);
CREATE INDEX IF NOT EXISTS idx_client_machines_machine_active ON client_machines(machine_id, active);
CREATE INDEX IF NOT EXISTS idx_maintenance_order_technicians_employee ON maintenance_order_technicians(employee_id);
CREATE INDEX IF NOT EXISTS idx_maintenance_cards_machine ON maintenance_cards(machine_id);
CREATE INDEX IF NOT EXISTS idx_workshop_orders_client ON workshop_orders(client_id);
CREATE INDEX IF NOT EXISTS idx_workshop_orders_status ON workshop_orders(status);
CREATE INDEX IF NOT EXISTS idx_workshop_order_technicians_employee ON workshop_order_technicians(employee_id);
CREATE INDEX IF NOT EXISTS idx_workshop_design_files_order ON workshop_design_files(order_id);
CREATE INDEX IF NOT EXISTS idx_secondary_offcuts_material_status ON secondary_warehouse_offcuts(material_id, status);
CREATE INDEX IF NOT EXISTS idx_inventory_movements_material_created ON inventory_movements(material_id, created_at);
CREATE INDEX IF NOT EXISTS idx_inventory_movements_source ON inventory_movements(source_type, source_id, created_at);
CREATE INDEX IF NOT EXISTS idx_stock_count_lines_session ON stock_count_lines(session_id, item_type);
CREATE INDEX IF NOT EXISTS idx_invoices_client_created ON invoices(client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_invoices_workshop_order ON invoices(workshop_order_id, kind);
CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(invoice_id, line_number);
CREATE INDEX IF NOT EXISTS idx_treasury_entries_created ON treasury_entries(created_at);
CREATE INDEX IF NOT EXISTS idx_treasury_entries_invoice ON treasury_entries(invoice_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(entity_type, entity_id, created_at);
CREATE INDEX IF NOT EXISTS idx_users_role_presence ON users(role, is_online, active, deleted_at);

CREATE TABLE IF NOT EXISTS user_notifications (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id BIGINT,
  event_type TEXT NOT NULL,
  message TEXT NOT NULL,
  href TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  read_at TIMESTAMPTZ,
  dismissed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_user_notifications_inbox
  ON user_notifications(user_id, dismissed_at, read_at, occurred_at, id);
