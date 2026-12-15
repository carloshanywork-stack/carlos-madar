const secretMarkers = [
  'SYN-PRIVATE-MAINTENANCE-NOTE-9c1',
  'SYN-PRIVATE-VISIT-NOTE-9c2',
  'SYN-TOKEN-VALUE-9c3',
  'SYN-OUTBOX-PAYLOAD-9c4',
  'SYN-FILE-PATH-9c5',
  'SYN-FINANCIAL-NOTE-9c6'
];

export function createMigrationPlanReviewFixture() {
  const tables = {
    maintenance_orders: [{
      id: 'SYN-MAINT-001',
      cycle_id: 'SYN-CYCLE-2026-01',
      client_id: 'SYN-CLIENT-001',
      month: '2026-01',
      status: 'in_progress',
      notes: secretMarkers[0]
    }],
    orders: [
      {
        id: 'SYN-OLD-ORDER-MAINT',
        type: 'maintenance',
        client_id: 'SYN-CLIENT-001',
        cycle_id: 'SYN-CYCLE-2026-01',
        order_machine_id: 'SYN-LINK-001',
        status: 'completed'
      },
      {
        id: 'SYN-OLD-ORDER-WORKSHOP',
        type: 'operation',
        quote_id: 'SYN-QUOTE-001',
        workshop_order_id: 'SYN-WORKSHOP-001',
        status: 'open'
      },
      {
        id: 'SYN-OLD-ORDER-INCOMPLETE',
        type: 'operation',
        quote_id: null,
        workshop_order_id: null,
        status: 'archived',
        deleted_at: '2026-01-06T00:00:00Z'
      }
    ],
    manufacturing_orders: [{
      id: 'SYN-MFG-001',
      order_id: 'SYN-OLD-ORDER-WORKSHOP',
      client_id: 'SYN-CLIENT-001',
      status: 'open'
    }],
    client_machines: [
      {
        id: 'SYN-LINK-001',
        client_id: 'SYN-CLIENT-001',
        machine_id: 'SYN-MACHINE-001',
        machine_code: 'SYN-ATM-001',
        site_area: 'Cairo',
        active: 1,
        first_seen_at: '2025-01-01T00:00:00Z'
      },
      {
        id: 'SYN-LINK-002',
        client_id: 'SYN-CLIENT-002',
        machine_id: 'SYN-MACHINE-001',
        machine_code: 'SYN-ATM-CONFLICT',
        site_area: 'Alexandria',
        active: 0,
        first_seen_at: '2025-02-01T00:00:00Z'
      }
    ],
    rep_visits: [
      {
        id: 'SYN-VISIT-001',
        card_id: 'SYN-CARD-001',
        rep_id: 'SYN-EMPLOYEE-001',
        started_at: '2026-01-03T09:00:00Z',
        ended_at: '2026-01-03T09:20:00Z',
        outcome: 'completed',
        notes: secretMarkers[1]
      },
      {
        id: 'SYN-VISIT-002',
        card_id: 'SYN-CARD-001',
        rep_id: 'SYN-EMPLOYEE-001',
        started_at: '2026-01-03T10:00:00Z',
        ended_at: '2026-01-03T10:15:00Z',
        outcome: 'follow_up'
      },
      {
        id: 'SYN-VISIT-003',
        card_id: 'SYN-DELETED-CARD',
        rep_id: 'SYN-EMPLOYEE-001',
        started_at: '2026-01-04T08:00:00Z',
        ended_at: null,
        outcome: 'incomplete'
      }
    ],
    maintenance_card_inspection_details: [{
      id: 'SYN-INSPECTION-001',
      visit_id: 'SYN-VISIT-001',
      field_key: 'cash_box',
      answer: 'SYNTHETIC-ANSWER'
    }],
    rep_visit_reviews: [
      {
        id: 'SYN-REVIEW-SELF',
        visit_id: 'SYN-VISIT-001',
        actor_id: 'SYN-EMPLOYEE-001',
        reviewer_id: 'SYN-EMPLOYEE-001',
        status: 'approved'
      },
      {
        id: 'SYN-REVIEW-MISSING-VISIT',
        visit_id: 'SYN-MISSING-VISIT',
        actor_id: 'SYN-EMPLOYEE-002',
        reviewer_id: 'SYN-EMPLOYEE-003',
        status: 'rejected'
      }
    ],
    order_machines: [
      { id: 'SYN-ORDER-MACHINE-001', order_id: 'SYN-OLD-ORDER-MAINT', machine_id: 'SYN-MACHINE-001' },
      { id: 'SYN-ORDER-MACHINE-002', order_id: 'SYN-OLD-ORDER-MAINT', machine_id: 'SYN-MACHINE-001', deleted_at: '2026-01-05T00:00:00Z' }
    ],
    invoices: [{
      id: 'SYN-INVOICE-001',
      client_id: 'SYN-CLIENT-001',
      status: 'partial',
      total_cents: 10000,
      private_note: secretMarkers[5]
    }],
    invoice_versions: [{
      id: 'SYN-INVOICE-VERSION-001',
      invoice_id: 'SYN-INVOICE-001',
      version: 1,
      total_cents: 10000
    }],
    invoice_items: [{
      id: 'SYN-INVOICE-ITEM-001',
      invoice_id: 'SYN-INVOICE-001',
      description: 'Synthetic item',
      amount_cents: 10000
    }],
    invoice_installments: [
      { id: 'SYN-INSTALLMENT-001', invoice_id: 'SYN-INVOICE-001', amount_cents: 4000, paid_cents: 4000 },
      { id: 'SYN-INSTALLMENT-002', invoice_id: 'SYN-INVOICE-001', amount_cents: 6000, paid_cents: 7000 }
    ],
    invoice_charge_operations: [{
      id: 'SYN-CHARGE-001',
      invoice_id: 'SYN-INVOICE-001',
      operation: 'payment_allocation',
      amount_cents: 11000
    }],
    inventory_movements: [
      { id: 'SYN-STOCK-ISSUE-001', material_id: 'SYN-MATERIAL-001', quantity: 10, direction: 'issue' },
      { id: 'SYN-STOCK-RETURN-001', material_id: 'SYN-MATERIAL-001', quantity: 4, direction: 'return' }
    ],
    manufacturing_material_consumptions: [
      { id: 'SYN-CONSUMPTION-001', order_id: 'SYN-OLD-ORDER-WORKSHOP', material_id: 'SYN-MATERIAL-001', quantity: 6 },
      { id: 'SYN-CONSUMPTION-002', order_id: 'SYN-OLD-ORDER-WORKSHOP', material_id: 'SYN-MATERIAL-001', quantity: 6 }
    ],
    secondary_warehouse_offcuts: [
      { id: 'SYN-OFFCUT-001', material_id: 'SYN-MATERIAL-001', width: 100, length: 200, status: 'available' },
      { id: 'SYN-OFFCUT-002', material_id: 'SYN-MATERIAL-001', width: 100, length: 200, status: 'reserved' }
    ],
    rep_visit_photos: [
      {
        id: 'SYN-PHOTO-001',
        visit_id: 'SYN-VISIT-001',
        file_id: 'SYN-SHARED-FILE-001',
        sha256: 'a'.repeat(64),
        size_bytes: 1024,
        path: secretMarkers[4]
      },
      {
        id: 'SYN-PHOTO-002',
        visit_id: 'SYN-VISIT-001',
        file_id: 'SYN-SHARED-FILE-001',
        sha256: 'a'.repeat(64),
        size_bytes: 1025,
        path: null
      }
    ],
    invoice_attachments: [
      {
        id: 'SYN-INVOICE-FILE-001',
        invoice_id: 'SYN-INVOICE-001',
        file_id: 'SYN-SHARED-FILE-001',
        path: secretMarkers[4]
      },
      {
        id: 'SYN-INVOICE-FILE-002',
        invoice_id: 'SYN-INVOICE-001',
        file_id: 'SYN-SHARED-FILE-001',
        path: null
      }
    ],
    native_device_session_tokens: [{
      id: 'SYN-TOKEN-001',
      token_hash: secretMarkers[2],
      session_id: 'SYN-SESSION-001',
      device_id: 'SYN-DEVICE-001'
    }],
    operations_event_outbox: [
      {
        id: 'SYN-OUTBOX-PENDING',
        publication_key: 'SYN-PUBLICATION-001',
        event_type: 'synthetic.pending',
        status: 'pending',
        payload: secretMarkers[3]
      },
      {
        id: 'SYN-OUTBOX-DELIVERED',
        publication_key: 'SYN-PUBLICATION-002',
        event_type: 'synthetic.delivered',
        status: 'delivered',
        payload: secretMarkers[3]
      }
    ]
  };

  return { tables, secretMarkers };
}
