import { createSyntheticMigrationManifest } from './synthetic-import.mjs';

export function createSyntheticRehearsalFixture() {
  const tables = {
    machines: [{
      id: 'M-001',
      client_id: 'C-001',
      code: 'ATM-001',
      name_ar: 'ماكينة تجريبية',
      name_en: 'Synthetic ATM',
      area: 'Cairo',
      latitude: 30.0444,
      longitude: 31.2357,
      is_location_locked: 0,
      geofence_radius_meters: 50,
      area_name: 'Test Area',
      active: 1,
      created_at: '2026-12-13T08:00:00Z',
      updated_at: '2026-12-13T08:30:00Z',
      deleted_at: null,
      maintenance_note: 'Synthetic only'
    }],
    clients: [{
      id: 'C-001',
      code: 'CL-001',
      name: 'Synthetic Client',
      name_ar: 'عميل تجريبي',
      name_en: 'Synthetic Client',
      contact_name: null,
      phone: null,
      email: null,
      address: null,
      notes: null,
      primary_color: '#173a66',
      secondary_color: '#f49b36',
      logo_path: '',
      storage_code: 'SYNTHETIC-ONLY',
      created_at: '2026-12-13T07:00:00Z',
      deleted_at: null
    }],
    employees: [{
      id: '31',
      name: 'Synthetic Technician',
      department: 'Maintenance',
      active: 1,
      created_at: '2026-12-13T06:00:00Z',
      hire_date: '2024-02-01',
      deleted_at: null
    }]
  };
  return {
    manifest: createSyntheticMigrationManifest({
      sourceSystem: 'synthetic-fixture-v1',
      batchKey: 'migration-rehearsal-001',
      tables
    }),
    tables
  };
}
