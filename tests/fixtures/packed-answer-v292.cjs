'use strict';
// A small but complete answer of get_management_read_bundle_v292, shared by the tests.
const id = (kind, n) => `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const pack = ids => Buffer.from(ids.map(x => x.replace(/-/g, '')).join(''), 'hex').toString('base64');
const ITEM = [id(1, 1), id(1, 2)], LOC = [id(2, 1), id(2, 2)], PERSON = [id(3, 1)], WORK = [id(4, 1), id(4, 2)], GHOST = id(9, 9);
const SECOND = 1000000, NOON = Date.UTC(2026, 11, 25, 12, 0, 0) * 1000;

// One small but complete packet, as the database sends it.
function packet(change = {}) {
  const empty = columns => Object.fromEntries([['n', 0], ...columns.map(c => [c, null])]);
  return {
    schema_version: 1, read_contract: null, wire_format: 'columns-v2', actor_id: 'actor', session_id: 'session', tab: 'tracker',
    revision: 30, catalog_revision: 4, unchanged: false, delta: false, location_ids: [], generated_at: '2026-12-25T12:00:00+00:00',
    rules: { max_rounds: 3, repeat_match_action: 'auto_pass' },
    keys: { i: pack(ITEM), l: pack(LOC), u: pack(PERSON) },
    assignments: { n: 2, id: pack(WORK), location_id: [0, 1], assigned_to: [0, null], status: ['completed', 'pending'], assigned_at: [NOON, null],
      created_at: [NOON + 1, NOON + 120000], counter_r2_id: null, counter_r3_id: null, wms_closed_at: null, wms_closed_by: null },
    snapshots: { n: 2, id: pack([id(5, 1), id(5, 2)]), created_at: [NOON, NOON], location_id: [0, 1], item_id: [0, 1], onhand_qty: [0, 12.5], al_qty: null },
    counts: { n: 1, id: pack([id(6, 1)]), assignment_id: [0], item_id: [0], round: [1], count_qty: [0], counted_by: [-1], counted_by_x: [GHOST],
      counted_at: [NOON + 59 * SECOND], actual_counter_name: ['สมชาย'], type_issue: null, remark: null, photo_url: null },
    approvals: empty(['id', 'assignment_id', 'item_id', 'final_qty', 'variance', 'resolution', 'supervisor_note', 'approved_by', 'approved_at', 'wms_fixed',
      'wms_fixed_at', 'wms_fixed_by', 'review_status', 'released_to_wms', 'draft_saved_by', 'draft_saved_at', 'updated_at']),
    audit: { n: 3, id: null, session_id: [null, '', 'elsewhere'], location_id: [0, null, 1], item_id: null, assignment_id: [0, 0, 1],
      action: ['a', 'b', 'c'], old_value: null, new_value: ['1', null, ''], created_at: [NOON, NOON, NOON] },
    details: { n: 2, location_id: [0, 0], item_id: [0, 0], license_plate: ['LP1', 'LP2'], lot: null, inventory_status: ['Good', 'Good'], qty: [1, 2], uom: null },
    jobs: { n: 1, id: pack([id(7, 1)]), job_code: ['JOB-1'], assigned_to: [0], status: ['pending'], job_no: [1] },
    job_items: { n: 1, job_id: [0], location_id: [1], item_id: [1], sort_order: [0] },
    found: empty(['id', 'status', 'source_type', 'location_code', 'license_plate', 'lot', 'inventory_status', 'item_code', 'description', 'uom', 'qty',
      'actual_counter_name', 'discovered_at', 'discovered_by', 'assignment_id', 'location_id', 'item_id', 'type_issue', 'remark', 'reviewed_at', 'supervisor_note', 'photo_url']),
    paper: empty(['id', 'source_type', 'source_assignment_id', 'source_location_id', 'source_item_id', 'location_code', 'item_code', 'count1', 'count2', 'count3',
      'physical_count', 'updated_at', 'created_at']),
    items: { n: 2, code: ['ITEM-1', 'ITEM-2'], description: null, uom: ['EA', 'EA'], category: null },
    locations: { n: 2, code: ['A-1', 'A-2'], zone: ['A', 'A'], area: null, row_no: null, level: null },
    profiles: { n: 1, id: [0], name: ['Admin'] }, remarks: empty(['id', 'label']), master: empty(['item_code', 'attributes']), settings: empty(['key', 'value']),
    ...change,
  };
}

module.exports = { id, pack, packet, ITEM, LOC, PERSON, WORK, GHOST, SECOND, NOON };
