-- MADAR V3 inventory, custody, quotation, cut-plan and workshop draft.

CREATE TABLE material_categories (
  id UUID PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE material_catalogs (
  id UUID PRIMARY KEY,
  category_id UUID REFERENCES material_categories(id),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE materials (
  id UUID PRIMARY KEY,
  catalog_id UUID REFERENCES material_catalogs(id),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  width NUMERIC(18,6),
  length NUMERIC(18,6),
  thickness NUMERIC(18,6),
  orientation TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'inactive', 'archived')),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (width IS NULL OR width > 0),
  CHECK (length IS NULL OR length > 0),
  CHECK (thickness IS NULL OR thickness > 0)
);

CREATE TABLE material_prices (
  id UUID PRIMARY KEY,
  material_id UUID NOT NULL REFERENCES materials(id),
  price_kind TEXT NOT NULL CHECK (price_kind IN ('reference', 'actual', 'override')),
  price_piasters BIGINT NOT NULL CHECK (price_piasters >= 0),
  unit TEXT NOT NULL,
  effective_from TIMESTAMPTZ NOT NULL,
  effective_to TIMESTAMPTZ,
  approved_by UUID REFERENCES users(id),
  operation_id UUID NOT NULL UNIQUE,
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);

CREATE INDEX material_prices_effective_idx ON material_prices(material_id, price_kind, effective_from DESC);

CREATE TABLE warehouses (
  id UUID PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('maintenance_stock', 'workshop_material', 'offcuts', 'custody')),
  location TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE purchases (
  id UUID PRIMARY KEY,
  supplier_name TEXT,
  purchased_at TIMESTAMPTZ NOT NULL,
  total_piasters BIGINT NOT NULL CHECK (total_piasters >= 0),
  payment_method TEXT NOT NULL CHECK (payment_method = 'cash'),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  paid_from TEXT NOT NULL CHECK (paid_from IN ('treasury', 'custody')),
  custody_account_id UUID,
  maintenance_order_id UUID REFERENCES maintenance_orders(id),
  workshop_order_id UUID,
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'received', 'cancelled')),
  operation_id UUID NOT NULL UNIQUE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL,
  CHECK ((paid_from = 'treasury' AND custody_account_id IS NULL) OR (paid_from = 'custody' AND custody_account_id IS NOT NULL)),
  CHECK (maintenance_order_id IS NULL OR workshop_order_id IS NULL)
);

CREATE TABLE purchase_lines (
  id UUID PRIMARY KEY,
  purchase_id UUID NOT NULL REFERENCES purchases(id),
  material_id UUID NOT NULL REFERENCES materials(id),
  quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
  unit TEXT NOT NULL,
  unit_cost_piasters BIGINT NOT NULL CHECK (unit_cost_piasters >= 0),
  display_position INTEGER NOT NULL CHECK (display_position >= 0),
  UNIQUE (purchase_id, display_position),
  UNIQUE (purchase_id, material_id)
);

CREATE TABLE goods_receipts (
  id UUID PRIMARY KEY,
  purchase_id UUID NOT NULL REFERENCES purchases(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  received_at TIMESTAMPTZ NOT NULL,
  received_by UUID REFERENCES users(id),
  operation_id UUID NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('posted', 'reversed'))
);

CREATE TABLE offcuts (
  id UUID PRIMARY KEY,
  material_id UUID NOT NULL REFERENCES materials(id),
  origin_type TEXT NOT NULL CHECK (origin_type IN ('cut_plan', 'workshop_order', 'stock_count', 'manual_import', 'legacy_archive')),
  origin_id UUID NOT NULL,
  width NUMERIC(18,6) NOT NULL CHECK (width > 0),
  length NUMERIC(18,6) NOT NULL CHECK (length > 0),
  thickness_mm NUMERIC(18,6) CHECK (thickness_mm IS NULL OR thickness_mm > 0),
  shape JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(shape) = 'object'),
  remaining_area NUMERIC(24,8) NOT NULL CHECK (remaining_area >= 0),
  book_value_piasters BIGINT NOT NULL CHECK (book_value_piasters >= 0),
  quality TEXT NOT NULL CHECK (quality IN ('usable', 'limited', 'scrap', 'review')),
  warehouse_id UUID REFERENCES warehouses(id),
  status TEXT NOT NULL CHECK (status IN ('available', 'reserved', 'consumed', 'scrapped', 'review')),
  created_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  operation_id UUID NOT NULL UNIQUE,
  created_by UUID REFERENCES users(id),
  source_purchase_id UUID
);

CREATE INDEX offcuts_available_material_idx ON offcuts(material_id, width, length) WHERE status = 'available';

CREATE TABLE stock_movements (
  id UUID PRIMARY KEY,
  material_id UUID NOT NULL REFERENCES materials(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  movement_kind TEXT NOT NULL CHECK (movement_kind IN ('purchase', 'issue', 'return', 'adjustment', 'transfer', 'consumption', 'reversal')),
  quantity_delta NUMERIC(18,4) NOT NULL CHECK (quantity_delta <> 0),
  amount_piasters BIGINT CHECK (amount_piasters IS NULL OR amount_piasters >= 0),
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  operation_id UUID NOT NULL UNIQUE,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_by UUID REFERENCES users(id),
  reversal_of UUID REFERENCES stock_movements(id)
);

CREATE INDEX stock_movements_material_time_idx ON stock_movements(material_id, warehouse_id, occurred_at);
CREATE INDEX stock_movements_source_idx ON stock_movements(source_type, source_id);

CREATE TABLE stock_counts (
  id UUID PRIMARY KEY,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  counted_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'counted', 'approved', 'posted', 'cancelled')),
  counted_by UUID REFERENCES users(id),
  approved_by UUID REFERENCES users(id),
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE stock_count_lines (
  id UUID PRIMARY KEY,
  stock_count_id UUID NOT NULL REFERENCES stock_counts(id),
  material_id UUID REFERENCES materials(id),
  offcut_id UUID REFERENCES offcuts(id),
  expected_quantity NUMERIC(18,4),
  observed_quantity NUMERIC(18,4) NOT NULL CHECK (observed_quantity >= 0),
  reason TEXT,
  CHECK ((material_id IS NULL) <> (offcut_id IS NULL))
);

CREATE TABLE reservations (
  id UUID PRIMARY KEY,
  material_id UUID REFERENCES materials(id),
  offcut_id UUID REFERENCES offcuts(id),
  warehouse_id UUID REFERENCES warehouses(id),
  order_id UUID,
  quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'consumed', 'released', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL,
  released_at TIMESTAMPTZ,
  operation_id UUID NOT NULL UNIQUE,
  CHECK ((material_id IS NULL) <> (offcut_id IS NULL))
);

CREATE UNIQUE INDEX reservations_active_offcut_idx ON reservations(offcut_id) WHERE offcut_id IS NOT NULL AND status = 'active';
CREATE INDEX reservations_order_idx ON reservations(order_id, status);

CREATE TABLE custody_accounts (
  id UUID PRIMARY KEY,
  employee_id UUID NOT NULL REFERENCES employees(id),
  kind TEXT NOT NULL CHECK (kind IN ('cash', 'material', 'tool')),
  status TEXT NOT NULL CHECK (status IN ('active', 'closed')),
  opened_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  operation_id UUID NOT NULL UNIQUE,
  warehouse_id UUID UNIQUE REFERENCES warehouses(id),
  UNIQUE (employee_id, kind, opened_at),
  CHECK ((status = 'active' AND closed_at IS NULL) OR (status = 'closed' AND closed_at IS NOT NULL)),
  CHECK ((kind = 'cash' AND warehouse_id IS NULL) OR (kind IN ('material','tool') AND warehouse_id IS NOT NULL))
);

CREATE UNIQUE INDEX custody_accounts_one_active_idx ON custody_accounts(employee_id, kind) WHERE status = 'active';

ALTER TABLE purchases
  ADD CONSTRAINT purchases_custody_account_fk FOREIGN KEY (custody_account_id) REFERENCES custody_accounts(id);

CREATE TABLE custody_movements (
  id UUID PRIMARY KEY,
  custody_account_id UUID NOT NULL REFERENCES custody_accounts(id),
  material_id UUID REFERENCES materials(id),
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  quantity NUMERIC(18,4) CHECK (quantity IS NULL OR quantity > 0),
  amount_piasters BIGINT CHECK (amount_piasters IS NULL OR amount_piasters >= 0),
  maintenance_order_id UUID REFERENCES maintenance_orders(id),
  workshop_order_id UUID,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  operation_id UUID NOT NULL UNIQUE,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_by UUID REFERENCES users(id),
  CHECK (quantity IS NOT NULL OR amount_piasters IS NOT NULL),
  CHECK (maintenance_order_id IS NULL OR workshop_order_id IS NULL)
);

CREATE TABLE custody_settlements (
  id UUID PRIMARY KEY,
  custody_account_id UUID NOT NULL REFERENCES custody_accounts(id),
  settled_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'posted', 'reversed', 'cancelled')),
  cash_piasters BIGINT NOT NULL DEFAULT 0 CHECK (cash_piasters >= 0),
  notes TEXT,
  approved_by UUID REFERENCES users(id),
  operation_id UUID NOT NULL UNIQUE,
  posted_operation_id UUID UNIQUE
);

CREATE TABLE custody_settlement_lines (
  id UUID PRIMARY KEY,
  settlement_id UUID NOT NULL REFERENCES custody_settlements(id),
  material_id UUID NOT NULL REFERENCES materials(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters >= 0),
  display_position INTEGER NOT NULL CHECK (display_position >= 0),
  UNIQUE (settlement_id, material_id)
);

CREATE TABLE quotations (
  id UUID PRIMARY KEY,
  client_id UUID REFERENCES clients(id),
  display_number TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('draft', 'presented', 'approved', 'rejected', 'expired', 'cancelled', 'converted')),
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE TABLE quote_versions (
  id UUID PRIMARY KEY,
  quotation_id UUID NOT NULL REFERENCES quotations(id),
  version INTEGER NOT NULL CHECK (version > 0),
  status TEXT NOT NULL CHECK (status IN ('draft', 'presented', 'approved', 'superseded', 'cancelled')),
  selected_cost_snapshot_id UUID,
  chosen_multiplier NUMERIC(14,6) CHECK (chosen_multiplier IS NULL OR chosen_multiplier >= 0),
  chosen_margin_piasters BIGINT CHECK (chosen_margin_piasters IS NULL OR chosen_margin_piasters >= 0),
  valid_until DATE,
  created_at TIMESTAMPTZ NOT NULL,
  created_by UUID REFERENCES users(id),
  UNIQUE (quotation_id, version)
);

CREATE TABLE quote_items (
  id UUID PRIMARY KEY,
  quote_version_id UUID NOT NULL REFERENCES quote_versions(id),
  description TEXT NOT NULL,
  quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
  selling_price_piasters BIGINT NOT NULL CHECK (selling_price_piasters >= 0),
  display_position INTEGER NOT NULL CHECK (display_position >= 0),
  UNIQUE (quote_version_id, display_position)
);

CREATE TABLE item_components (
  id UUID PRIMARY KEY,
  quote_item_id UUID NOT NULL REFERENCES quote_items(id),
  material_id UUID NOT NULL REFERENCES materials(id),
  dimensions JSONB NOT NULL CHECK (jsonb_typeof(dimensions) = 'object'),
  quantity NUMERIC(18,6) NOT NULL CHECK (quantity > 0),
  unit TEXT NOT NULL,
  waste_factor NUMERIC(10,6) NOT NULL DEFAULT 0 CHECK (waste_factor >= 0),
  display_position INTEGER NOT NULL CHECK (display_position >= 0)
);

CREATE TABLE cost_snapshots (
  id UUID PRIMARY KEY,
  quote_version_id UUID NOT NULL REFERENCES quote_versions(id),
  formula_version TEXT NOT NULL,
  input_snapshot JSONB NOT NULL CHECK (jsonb_typeof(input_snapshot) = 'object'),
  total_cost_piasters BIGINT NOT NULL CHECK (total_cost_piasters >= 0),
  calculated_at TIMESTAMPTZ NOT NULL,
  calculated_by UUID REFERENCES users(id),
  UNIQUE (quote_version_id, formula_version, calculated_at)
);

ALTER TABLE quote_versions
  ADD CONSTRAINT quote_versions_cost_snapshot_fk FOREIGN KEY (selected_cost_snapshot_id) REFERENCES cost_snapshots(id);

CREATE TABLE packaging_lines (
  id UUID PRIMARY KEY,
  quote_version_id UUID NOT NULL REFERENCES quote_versions(id),
  description TEXT NOT NULL,
  quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
  unit_cost_piasters BIGINT NOT NULL CHECK (unit_cost_piasters >= 0),
  manual_override BOOLEAN NOT NULL DEFAULT FALSE,
  override_reason TEXT,
  display_position INTEGER NOT NULL CHECK (display_position >= 0)
);

CREATE TABLE design_files (
  id UUID PRIMARY KEY,
  workshop_order_id UUID,
  quote_version_id UUID REFERENCES quote_versions(id),
  file_id UUID NOT NULL REFERENCES files(id),
  file_role TEXT NOT NULL CHECK (file_role IN ('source', 'preview', 'approved', 'delivery', 'cut_export')),
  version INTEGER NOT NULL CHECK (version > 0),
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE cut_plans (
  id UUID PRIMARY KEY,
  quote_version_id UUID REFERENCES quote_versions(id),
  workshop_order_id UUID,
  source_design_file_id UUID NOT NULL REFERENCES design_files(id),
  algorithm_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'proposed', 'selected', 'rejected', 'consumed')),
  created_at TIMESTAMPTZ NOT NULL,
  created_by UUID REFERENCES users(id),
  selected_at TIMESTAMPTZ
);

CREATE TABLE cut_sheets (
  id UUID PRIMARY KEY,
  cut_plan_id UUID NOT NULL REFERENCES cut_plans(id),
  material_id UUID NOT NULL REFERENCES materials(id),
  sheet_width NUMERIC(18,6) NOT NULL CHECK (sheet_width > 0),
  sheet_length NUMERIC(18,6) NOT NULL CHECK (sheet_length > 0),
  sheet_index INTEGER NOT NULL CHECK (sheet_index >= 0),
  unique (cut_plan_id, sheet_index)
);

CREATE TABLE cut_parts (
  id UUID PRIMARY KEY,
  cut_sheet_id UUID NOT NULL REFERENCES cut_sheets(id),
  design_part_id TEXT NOT NULL,
  transform JSONB NOT NULL CHECK (jsonb_typeof(transform) = 'object'),
  width NUMERIC(18,6) NOT NULL CHECK (width > 0),
  length NUMERIC(18,6) NOT NULL CHECK (length > 0),
  spacing NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (spacing >= 0),
  rotation_degrees NUMERIC(8,3) NOT NULL DEFAULT 0,
  display_position INTEGER NOT NULL CHECK (display_position >= 0)
);

CREATE TABLE workshop_orders (
  id UUID PRIMARY KEY,
  approved_quote_version_id UUID NOT NULL UNIQUE REFERENCES quote_versions(id),
  responsible_employee_id UUID REFERENCES employees(id),
  display_number TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('approved', 'queued', 'in_progress', 'quality_review', 'ready', 'delivered', 'cancelled')),
  accepted_scope JSONB NOT NULL CHECK (jsonb_typeof(accepted_scope) = 'object'),
  approved_at TIMESTAMPTZ NOT NULL,
  created_by UUID REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);

ALTER TABLE design_files
  ADD CONSTRAINT design_files_workshop_order_fk FOREIGN KEY (workshop_order_id) REFERENCES workshop_orders(id);
ALTER TABLE cut_plans
  ADD CONSTRAINT cut_plans_workshop_order_fk FOREIGN KEY (workshop_order_id) REFERENCES workshop_orders(id);

CREATE TABLE stage_logs (
  id UUID PRIMARY KEY,
  workshop_order_id UUID NOT NULL REFERENCES workshop_orders(id),
  employee_id UUID REFERENCES employees(id),
  stage_name TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('started', 'paused', 'resumed', 'completed', 'reopened')),
  occurred_at TIMESTAMPTZ NOT NULL,
  notes TEXT,
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE work_sessions (
  id UUID PRIMARY KEY,
  workshop_order_id UUID NOT NULL REFERENCES workshop_orders(id),
  employee_id UUID NOT NULL REFERENCES employees(id),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'ended')),
  operation_id UUID NOT NULL UNIQUE,
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);

CREATE UNIQUE INDEX work_sessions_one_running_order_idx ON work_sessions(workshop_order_id) WHERE status = 'running';
CREATE INDEX work_sessions_employee_time_idx ON work_sessions(employee_id, started_at);

CREATE TABLE order_extra_costs (
  id UUID PRIMARY KEY,
  workshop_order_id UUID NOT NULL REFERENCES workshop_orders(id),
  category TEXT NOT NULL,
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters >= 0),
  evidence_file_id UUID REFERENCES files(id),
  entered_by UUID REFERENCES users(id),
  approved_by UUID REFERENCES users(id),
  occurred_at TIMESTAMPTZ NOT NULL,
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE deliveries (
  id UUID PRIMARY KEY,
  workshop_order_id UUID NOT NULL REFERENCES workshop_orders(id),
  delivered_by UUID REFERENCES users(id),
  accepted_by UUID REFERENCES users(id),
  delivered_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  delivered_quantity NUMERIC(18,4) NOT NULL CHECK (delivered_quantity >= 0),
  evidence_file_id UUID REFERENCES files(id),
  operation_id UUID NOT NULL UNIQUE,
  CHECK (accepted_at IS NULL OR accepted_at >= delivered_at)
);

CREATE TABLE offcut_allocations (
  id UUID PRIMARY KEY,
  offcut_id UUID NOT NULL REFERENCES offcuts(id),
  cut_plan_id UUID REFERENCES cut_plans(id),
  workshop_order_id UUID REFERENCES workshop_orders(id),
  planned_width NUMERIC(18,6),
  planned_length NUMERIC(18,6),
  allow_rotation BOOLEAN NOT NULL DEFAULT FALSE,
  quantity NUMERIC(18,6) NOT NULL CHECK (quantity > 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'consumed', 'released', 'cancelled')),
  operation_id UUID NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL,
  CHECK (cut_plan_id IS NOT NULL OR workshop_order_id IS NOT NULL)
);

CREATE UNIQUE INDEX offcut_allocations_active_idx ON offcut_allocations(offcut_id) WHERE status = 'reserved';

CREATE TABLE offcut_cut_confirmations (
  id UUID PRIMARY KEY,
  allocation_id UUID NOT NULL UNIQUE REFERENCES offcut_allocations(id),
  source_offcut_id UUID NOT NULL REFERENCES offcuts(id),
  workshop_order_id UUID NOT NULL REFERENCES workshop_orders(id),
  operation_id UUID NOT NULL UNIQUE,
  confirmed_by UUID NOT NULL REFERENCES users(id),
  planned_width NUMERIC(18,6) NOT NULL CHECK (planned_width > 0),
  planned_length NUMERIC(18,6) NOT NULL CHECK (planned_length > 0),
  actual_width NUMERIC(18,6) NOT NULL CHECK (actual_width > 0),
  actual_length NUMERIC(18,6) NOT NULL CHECK (actual_length > 0),
  actual_rotation BOOLEAN NOT NULL DEFAULT FALSE,
  remainder_disposition TEXT NOT NULL CHECK (remainder_disposition IN ('usable', 'scrap')),
  remainder_side TEXT CHECK (remainder_side IS NULL OR remainder_side IN ('right', 'bottom')),
  remainder_offcut_id UUID UNIQUE REFERENCES offcuts(id),
  consumed_area NUMERIC(24,8) NOT NULL CHECK (consumed_area > 0),
  remainder_area NUMERIC(24,8) NOT NULL DEFAULT 0 CHECK (remainder_area >= 0),
  consumed_value_piasters BIGINT NOT NULL CHECK (consumed_value_piasters >= 0),
  remainder_value_piasters BIGINT NOT NULL DEFAULT 0 CHECK (remainder_value_piasters >= 0),
  reason TEXT,
  cost_status TEXT NOT NULL DEFAULT 'not_applicable' CHECK (cost_status IN ('not_applicable', 'pending', 'posted')),
  cost_reviewed_by UUID REFERENCES users(id),
  cost_reviewed_at TIMESTAMPTZ,
  cost_operation_id UUID UNIQUE,
  confirmed_at TIMESTAMPTZ NOT NULL,
  CHECK ((remainder_disposition='usable' AND remainder_side IS NOT NULL AND remainder_offcut_id IS NOT NULL AND remainder_area > 0)
      OR (remainder_disposition='scrap' AND remainder_side IS NULL AND remainder_offcut_id IS NULL AND remainder_area = 0 AND remainder_value_piasters = 0 AND reason IS NOT NULL)),
  CHECK ((cost_status IN ('not_applicable','pending') AND cost_reviewed_by IS NULL AND cost_reviewed_at IS NULL AND cost_operation_id IS NULL)
      OR (cost_status='posted' AND cost_reviewed_by IS NOT NULL AND cost_reviewed_at IS NOT NULL AND cost_operation_id IS NOT NULL))
);

CREATE TABLE workshop_material_purchases (
  id UUID PRIMARY KEY,
  material_id UUID NOT NULL REFERENCES materials(id),
  quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
  unit TEXT NOT NULL,
  total_piasters BIGINT NOT NULL CHECK (total_piasters > 0),
  unit_cost_piasters BIGINT NOT NULL CHECK (unit_cost_piasters >= 0),
  purchased_at TIMESTAMPTZ NOT NULL,
  paid_from TEXT NOT NULL CHECK (paid_from IN ('treasury', 'custody')),
  custody_account_id UUID REFERENCES custody_accounts(id),
  status TEXT NOT NULL CHECK (status IN ('posted', 'reversed')),
  operation_id UUID NOT NULL UNIQUE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL,
  CHECK ((paid_from='treasury' AND custody_account_id IS NULL) OR (paid_from='custody' AND custody_account_id IS NOT NULL))
);

CREATE INDEX workshop_material_purchases_material_time_idx ON workshop_material_purchases(material_id, purchased_at DESC);

CREATE TABLE workshop_material_cost_allocations (
  id UUID PRIMARY KEY,
  purchase_id UUID NOT NULL REFERENCES workshop_material_purchases(id),
  material_id UUID NOT NULL REFERENCES materials(id),
  allocation_kind TEXT NOT NULL CHECK (allocation_kind IN ('consumption', 'offcut')),
  workshop_order_id UUID REFERENCES workshop_orders(id),
  offcut_id UUID REFERENCES offcuts(id),
  quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters >= 0),
  cost_center_id UUID REFERENCES cost_centers(id),
  reason TEXT NOT NULL,
  operation_id UUID NOT NULL UNIQUE,
  allocated_by UUID REFERENCES users(id),
  allocated_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  reversal_of UUID REFERENCES workshop_material_cost_allocations(id),
  CHECK ((allocation_kind='consumption' AND workshop_order_id IS NOT NULL AND offcut_id IS NULL)
      OR (allocation_kind='offcut' AND offcut_id IS NOT NULL)),
  CHECK (status='posted' OR (status='reversed' AND reversal_of IS NULL))
);

CREATE INDEX workshop_material_cost_allocations_purchase_status_idx ON workshop_material_cost_allocations(purchase_id, status);
CREATE UNIQUE INDEX workshop_material_cost_allocations_active_offcut_idx ON workshop_material_cost_allocations(offcut_id)
  WHERE allocation_kind='offcut' AND status='posted';

ALTER TABLE offcuts ADD CONSTRAINT offcuts_source_purchase_fk FOREIGN KEY (source_purchase_id) REFERENCES workshop_material_purchases(id);

ALTER TABLE reservations
  ADD CONSTRAINT reservations_order_fk FOREIGN KEY (order_id) REFERENCES workshop_orders(id);
ALTER TABLE custody_movements
  ADD CONSTRAINT custody_movements_workshop_order_fk FOREIGN KEY (workshop_order_id) REFERENCES workshop_orders(id);
ALTER TABLE purchases
  ADD CONSTRAINT purchases_workshop_order_fk FOREIGN KEY (workshop_order_id) REFERENCES workshop_orders(id);
