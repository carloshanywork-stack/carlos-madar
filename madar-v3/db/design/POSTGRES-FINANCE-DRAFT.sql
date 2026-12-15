-- MADAR V3 finance and payroll logical schema draft.
-- All amounts are integer EGP piasters. Posting/balance invariants also require
-- transaction-level service checks; cross-row balance cannot be a row CHECK.

CREATE TABLE expense_categories (
  id UUID PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL UNIQUE,
  account_id UUID,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE business_targets (
  id UUID PRIMARY KEY,
  effective_month TEXT NOT NULL CHECK (effective_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  sales_target_piasters BIGINT NOT NULL CHECK (sales_target_piasters >= 0),
  fixed_expense_budget_piasters BIGINT NOT NULL CHECK (fixed_expense_budget_piasters >= 0),
  notes TEXT,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (effective_month)
);

CREATE TABLE salary_history (
  id UUID PRIMARY KEY,
  employee_id UUID NOT NULL REFERENCES employees(id),
  effective_month TEXT NOT NULL CHECK (effective_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  basic_piasters BIGINT NOT NULL CHECK (basic_piasters >= 0),
  approved_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (employee_id, effective_month)
);

CREATE TABLE payroll_adjustments (
  id UUID PRIMARY KEY,
  employee_id UUID NOT NULL REFERENCES employees(id),
  adjustment_date DATE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('overtime', 'deduction', 'bonus', 'absence', 'correction')),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters >= 0),
  days NUMERIC(8,3) CHECK (days IS NULL OR days >= 0),
  hours NUMERIC(8,3) CHECK (hours IS NULL OR hours >= 0),
  reason TEXT NOT NULL,
  operation_id UUID NOT NULL UNIQUE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE advances (
  id UUID PRIMARY KEY,
  employee_id UUID NOT NULL REFERENCES employees(id),
  issued_piasters BIGINT NOT NULL CHECK (issued_piasters > 0),
  issued_at TIMESTAMPTZ NOT NULL,
  reason TEXT,
  operation_id UUID NOT NULL UNIQUE,
  created_by UUID REFERENCES users(id)
);

CREATE TABLE advance_events (
  id UUID PRIMARY KEY,
  advance_id UUID NOT NULL REFERENCES advances(id),
  event_type TEXT NOT NULL CHECK (event_type IN ('issued', 'repaid', 'payroll_applied', 'reversed', 'adjusted')),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters > 0),
  occurred_at TIMESTAMPTZ NOT NULL,
  operation_id UUID NOT NULL UNIQUE,
  payroll_line_id UUID,
  created_by UUID REFERENCES users(id),
  notes TEXT
);

CREATE INDEX advance_events_advance_time_idx ON advance_events(advance_id, occurred_at);

CREATE TABLE payroll_runs (
  id UUID PRIMARY KEY,
  operation_id UUID NOT NULL UNIQUE,
  approved_operation_id UUID UNIQUE,
  month TEXT NOT NULL UNIQUE CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  status TEXT NOT NULL CHECK (status IN ('draft', 'prepared', 'approved', 'partially_paid', 'paid', 'reversed')),
  prepared_by UUID REFERENCES users(id),
  prepared_at TIMESTAMPTZ,
  approved_by UUID REFERENCES users(id),
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE TABLE payroll_lines (
  id UUID PRIMARY KEY,
  payroll_run_id UUID NOT NULL REFERENCES payroll_runs(id),
  employee_id UUID NOT NULL REFERENCES employees(id),
  basic_piasters BIGINT NOT NULL CHECK (basic_piasters >= 0),
  additions_piasters BIGINT NOT NULL DEFAULT 0 CHECK (additions_piasters >= 0),
  deductions_piasters BIGINT NOT NULL DEFAULT 0 CHECK (deductions_piasters >= 0),
  advance_piasters BIGINT NOT NULL DEFAULT 0 CHECK (advance_piasters >= 0),
  net_piasters BIGINT NOT NULL CHECK (net_piasters >= 0),
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  UNIQUE (payroll_run_id, employee_id)
);

CREATE TABLE payroll_line_advances (
  payroll_line_id UUID NOT NULL REFERENCES payroll_lines(id),
  advance_id UUID NOT NULL REFERENCES advances(id),
  applied_piasters BIGINT NOT NULL CHECK (applied_piasters > 0),
  operation_id UUID NOT NULL UNIQUE,
  PRIMARY KEY (payroll_line_id, advance_id)
);

ALTER TABLE advance_events
  ADD CONSTRAINT advance_events_payroll_line_fk FOREIGN KEY (payroll_line_id) REFERENCES payroll_lines(id);

CREATE TABLE advance_installments (
  id UUID PRIMARY KEY,
  advance_id UUID NOT NULL REFERENCES advances(id),
  due_month TEXT NOT NULL CHECK (due_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters > 0),
  status TEXT NOT NULL CHECK (status IN ('planned', 'partially_paid', 'paid', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE TABLE payroll_payments (
  id UUID PRIMARY KEY,
  payroll_line_id UUID NOT NULL REFERENCES payroll_lines(id),
  paid_piasters BIGINT NOT NULL CHECK (paid_piasters > 0),
  paid_at TIMESTAMPTZ NOT NULL,
  receipt_id UUID,
  operation_id UUID NOT NULL UNIQUE,
  paid_by UUID REFERENCES users(id)
);

CREATE TABLE payroll_settlements (
  id UUID PRIMARY KEY,
  payroll_line_id UUID NOT NULL UNIQUE REFERENCES payroll_lines(id),
  settled_piasters BIGINT NOT NULL CHECK (settled_piasters >= 0),
  settled_at TIMESTAMPTZ NOT NULL,
  settled_by UUID REFERENCES users(id),
  operation_id UUID NOT NULL UNIQUE,
  notes TEXT
);

CREATE TABLE accounts (
  id UUID PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  parent_id UUID REFERENCES accounts(id),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  system_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE expense_categories
  ADD CONSTRAINT expense_categories_account_fk FOREIGN KEY (account_id) REFERENCES accounts(id);

CREATE TABLE accounting_periods (
  id UUID PRIMARY KEY,
  month TEXT NOT NULL UNIQUE CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  closed_at TIMESTAMPTZ,
  closed_by UUID REFERENCES users(id),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  CHECK ((status = 'open' AND closed_at IS NULL AND closed_by IS NULL) OR (status = 'closed' AND closed_at IS NOT NULL))
);

CREATE TABLE accounting_period_events (
  id UUID PRIMARY KEY,
  period_id UUID NOT NULL REFERENCES accounting_periods(id),
  action TEXT NOT NULL CHECK (action IN ('opened', 'closed', 'reopened')),
  actor_id UUID REFERENCES users(id),
  reason TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE cost_centers (
  id UUID PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  department_id UUID REFERENCES departments(id),
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE account_mappings (
  id UUID PRIMARY KEY,
  mapping_key TEXT NOT NULL UNIQUE,
  account_id UUID NOT NULL REFERENCES accounts(id),
  approved BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE journal_entries (
  id UUID PRIMARY KEY,
  period_id UUID NOT NULL REFERENCES accounting_periods(id),
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  event_id UUID NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('draft', 'posted', 'reversed')),
  occurred_at TIMESTAMPTZ NOT NULL,
  posted_at TIMESTAMPTZ,
  posted_by UUID REFERENCES users(id),
  reversal_of UUID REFERENCES journal_entries(id),
  description TEXT,
  CHECK ((status = 'posted' AND posted_at IS NOT NULL) OR status <> 'posted')
);

CREATE INDEX journal_entries_source_idx ON journal_entries(source_type, source_id);
CREATE INDEX journal_entries_period_idx ON journal_entries(period_id, occurred_at);

CREATE TABLE journal_lines (
  id UUID PRIMARY KEY,
  journal_entry_id UUID NOT NULL REFERENCES journal_entries(id),
  account_id UUID NOT NULL REFERENCES accounts(id),
  cost_center_id UUID REFERENCES cost_centers(id),
  debit_piasters BIGINT NOT NULL DEFAULT 0 CHECK (debit_piasters >= 0),
  credit_piasters BIGINT NOT NULL DEFAULT 0 CHECK (credit_piasters >= 0),
  description TEXT,
  CHECK ((debit_piasters > 0 AND credit_piasters = 0) OR (credit_piasters > 0 AND debit_piasters = 0))
);

CREATE INDEX journal_lines_entry_idx ON journal_lines(journal_entry_id);
CREATE INDEX journal_lines_account_idx ON journal_lines(account_id, cost_center_id);

CREATE TABLE treasury_entries (
  id UUID PRIMARY KEY,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  kind TEXT NOT NULL,
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters > 0),
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  operation_id UUID NOT NULL UNIQUE,
  occurred_at TIMESTAMPTZ NOT NULL,
  posted_by UUID REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('posted', 'reversed')),
  reversal_of UUID REFERENCES treasury_entries(id)
);

CREATE INDEX treasury_time_idx ON treasury_entries(occurred_at, status);

CREATE TABLE receipts (
  id UUID PRIMARY KEY,
  treasury_entry_id UUID REFERENCES treasury_entries(id),
  document_number TEXT,
  payer TEXT,
  method TEXT NOT NULL CHECK (method IN ('cash', 'bank', 'cib', 'other')),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters > 0),
  received_at TIMESTAMPTZ NOT NULL,
  received_by UUID REFERENCES users(id),
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE expenses (
  id UUID PRIMARY KEY,
  treasury_entry_id UUID NOT NULL REFERENCES treasury_entries(id),
  category_id UUID REFERENCES expense_categories(id),
  description TEXT NOT NULL,
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters > 0),
  spent_at TIMESTAMPTZ NOT NULL,
  spent_by UUID REFERENCES users(id),
  evidence_file_id UUID,
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE maintenance_revenues (
  id UUID PRIMARY KEY,
  client_id UUID NOT NULL REFERENCES clients(id),
  month TEXT NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters >= 0),
  source_reference TEXT,
  operation_id UUID NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (client_id, month)
);

CREATE TABLE revenue_allocations (
  id UUID PRIMARY KEY,
  revenue_id UUID NOT NULL REFERENCES maintenance_revenues(id),
  machine_id UUID NOT NULL REFERENCES machines(id),
  weight NUMERIC(14,6) NOT NULL CHECK (weight >= 0),
  allocated_piasters BIGINT NOT NULL CHECK (allocated_piasters >= 0),
  UNIQUE (revenue_id, machine_id)
);

CREATE TABLE overhead_allocations (
  id UUID PRIMARY KEY,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  cost_center_id UUID NOT NULL REFERENCES cost_centers(id),
  basis TEXT NOT NULL,
  basis_version INTEGER NOT NULL CHECK (basis_version > 0),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters >= 0),
  calculated_at TIMESTAMPTZ NOT NULL,
  operation_id UUID NOT NULL UNIQUE
);

CREATE TABLE invoices (
  id UUID PRIMARY KEY,
  document_number TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('sales', 'purchase', 'other')),
  client_id UUID REFERENCES clients(id),
  status TEXT NOT NULL CHECK (status IN ('draft', 'pending_approval', 'issued', 'partially_paid', 'paid', 'cancelled', 'reversed')),
  currency TEXT NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
  subtotal_piasters BIGINT NOT NULL CHECK (subtotal_piasters >= 0),
  discount_piasters BIGINT NOT NULL DEFAULT 0 CHECK (discount_piasters >= 0),
  discount_rate_bps INTEGER CHECK (discount_rate_bps IS NULL OR discount_rate_bps BETWEEN 0 AND 10000),
  tax_piasters BIGINT NOT NULL DEFAULT 0 CHECK (tax_piasters >= 0),
  total_piasters BIGINT NOT NULL CHECK (total_piasters >= 0),
  due_date DATE,
  created_at TIMESTAMPTZ NOT NULL,
  created_by UUID REFERENCES users(id),
  issued_at TIMESTAMPTZ,
  issued_by UUID REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at TIMESTAMPTZ,
  CHECK (discount_piasters <= subtotal_piasters
    AND total_piasters = subtotal_piasters - discount_piasters + tax_piasters)
);

CREATE TABLE invoice_versions (
  id UUID PRIMARY KEY,
  invoice_id UUID NOT NULL REFERENCES invoices(id),
  version INTEGER NOT NULL CHECK (version > 0),
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  changed_by UUID REFERENCES users(id),
  changed_at TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL,
  UNIQUE (invoice_id, version)
);

CREATE TABLE invoice_items (
  id UUID PRIMARY KEY,
  invoice_id UUID NOT NULL REFERENCES invoices(id),
  description TEXT NOT NULL,
  quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
  unit_price_piasters BIGINT NOT NULL CHECK (unit_price_piasters >= 0),
  line_total_piasters BIGINT NOT NULL CHECK (line_total_piasters >= 0),
  tax_rate NUMERIC(8,5) CHECK (tax_rate IS NULL OR tax_rate BETWEEN 0 AND 1),
  display_position INTEGER NOT NULL CHECK (display_position >= 0),
  UNIQUE (invoice_id, display_position)
);

CREATE TABLE installments (
  id UUID PRIMARY KEY,
  invoice_id UUID NOT NULL REFERENCES invoices(id),
  installment_number INTEGER NOT NULL CHECK (installment_number > 0),
  due_date DATE NOT NULL,
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'partially_paid', 'paid', 'cancelled')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (invoice_id, installment_number)
);

CREATE TABLE payments (
  id UUID PRIMARY KEY,
  client_id UUID REFERENCES clients(id),
  method TEXT NOT NULL CHECK (method IN ('cash', 'bank', 'cib', 'other')),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters > 0),
  received_at TIMESTAMPTZ NOT NULL,
  received_by UUID REFERENCES users(id),
  receipt_id UUID REFERENCES receipts(id),
  operation_id UUID NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('posted', 'reversed')),
  reversal_of UUID REFERENCES payments(id)
);

CREATE TABLE payment_allocations (
  id UUID PRIMARY KEY,
  payment_id UUID NOT NULL REFERENCES payments(id),
  installment_id UUID REFERENCES installments(id),
  invoice_id UUID NOT NULL REFERENCES invoices(id),
  amount_piasters BIGINT NOT NULL CHECK (amount_piasters > 0),
  operation_id UUID NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL,
  CHECK (installment_id IS NULL OR invoice_id IS NOT NULL)
);

CREATE INDEX payment_allocations_invoice_idx ON payment_allocations(invoice_id);
CREATE INDEX payment_allocations_installment_idx ON payment_allocations(installment_id);

CREATE TABLE reminders (
  id UUID PRIMARY KEY,
  invoice_id UUID NOT NULL REFERENCES invoices(id),
  installment_id UUID REFERENCES installments(id),
  due_rule TEXT NOT NULL,
  due_at TIMESTAMPTZ NOT NULL,
  generated_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('scheduled_local', 'generated', 'dismissed', 'cancelled')),
  operation_id UUID NOT NULL UNIQUE
);
