import test from 'node:test'
import assert from 'node:assert/strict'
import { eligibleCompatibleInventoryItems, lifecycleActionFor, resolveReplacementInventorySource } from './lifecycleActions.js'

test('unknown lifecycle exposes Initialize and never Replace', () => {
  assert.equal(lifecycleActionFor({ lifecycleStatus: 'unknown', canInitialize: true, canReplace: true }), 'initialize')
})

for (const healthStatus of ['healthy', 'watch', 'overdue']) {
  test(`active ${healthStatus} lifecycle exposes Replace`, () => {
    assert.equal(lifecycleActionFor({ lifecycleStatus: 'active', healthStatus, canInitialize: true, canReplace: true }), 'replace')
  })
}

test('replacement availability does not depend on remaining percentage', () => {
  for (const remainingPercent of [80, 40, 17, -20, -145.5]) {
    assert.equal(lifecycleActionFor({ lifecycleStatus: 'active', healthStatus: 'healthy', remainingPercent, canReplace: true }), 'replace')
  }
})

test('permissions remain authoritative for lifecycle actions', () => {
  assert.equal(lifecycleActionFor({ lifecycleStatus: 'unknown', canInitialize: false, canReplace: true }), null)
  assert.equal(lifecycleActionFor({ lifecycleStatus: 'active', canInitialize: true, canReplace: false }), null)
})

test('Inventory is the default while an explicit persisted External source is preserved', () => {
  assert.equal(resolveReplacementInventorySource(undefined), 'inventory')
  assert.equal(resolveReplacementInventorySource(''), 'inventory')
  assert.equal(resolveReplacementInventorySource('inventory'), 'inventory')
  assert.equal(resolveReplacementInventorySource('external_untracked'), 'external_untracked')
})

// 16. A generic item compatible with the component being replaced appears in
// the dropdown (e.g. one "Charging Corona" item mapped to the K position).
test('eligibleCompatibleInventoryItems includes a generic item with an active compatibility row for this component', () => {
  const generic = { id: 'item-generic', name: 'Charging Corona' }
  const compatibilities = [{ inventory_item_id: 'item-generic', component_id: 'component-k' }]
  assert.deepEqual(eligibleCompatibleInventoryItems([generic], compatibilities, 'component-k'), [generic])
})

// 17. An item with no compatibility row for this component is excluded, even
// if present in the account's full inventory item list - never a
// component_id equality fallback.
test('eligibleCompatibleInventoryItems excludes an item with no mapping to this component', () => {
  const unrelated = { id: 'item-unrelated', name: 'Staple Cartridge' }
  const compatibilities = [{ inventory_item_id: 'item-unrelated', component_id: 'component-c' }]
  assert.deepEqual(eligibleCompatibleInventoryItems([unrelated], compatibilities, 'component-k'), [])
})

// One item mapped to several components (CMYK) is selectable for each of them.
test('eligibleCompatibleInventoryItems supports one item mapped to multiple components', () => {
  const generic = { id: 'item-generic', name: 'Charging Corona' }
  const compatibilities = [
    { inventory_item_id: 'item-generic', component_id: 'component-k' },
    { inventory_item_id: 'item-generic', component_id: 'component-c' },
  ]
  assert.deepEqual(eligibleCompatibleInventoryItems([generic], compatibilities, 'component-k'), [generic])
  assert.deepEqual(eligibleCompatibleInventoryItems([generic], compatibilities, 'component-c'), [generic])
  assert.deepEqual(eligibleCompatibleInventoryItems([generic], compatibilities, 'component-m'), [])
})

// 18. No compatibility mapping at all for this component -> empty result,
// which is what drives the dialog's "No compatible Inventory Item is
// configured for this component." empty state.
test('eligibleCompatibleInventoryItems returns empty when no mapping exists for this component at all', () => {
  const item = { id: 'item-1', name: 'Some Item' }
  assert.deepEqual(eligibleCompatibleInventoryItems([item], [], 'component-k'), [])
})

// --- Inventory replacement eligibility & stock status (component replacement fix) ---
import { replacementInventoryStatus } from './lifecycleActions.js'

const magenta = { id: 'i-m', name: 'Toner Magenta', is_active: true }
const cyan = { id: 'i-c', name: 'Toner Cyan', is_active: true }
const yellow = { id: 'i-y', name: 'Toner Yellow', is_active: true }
const black = { id: 'i-k', name: 'Toner Black', is_active: true }
const generic = { id: 'i-g', name: 'Generic', is_active: true }
const legacyUnmapped = { id: 'i-l', name: 'Legacy', is_active: true }
const all = [magenta, cyan, yellow, black, generic, legacyUnmapped]
const compat = [
  { inventory_item_id: 'i-m', component_id: 'TONER_M' }, { inventory_item_id: 'i-c', component_id: 'TONER_C' },
  { inventory_item_id: 'i-y', component_id: 'TONER_Y' }, { inventory_item_id: 'i-k', component_id: 'TONER_K' },
  { inventory_item_id: 'i-g', component_id: 'TONER_M' }, { inventory_item_id: 'i-g', component_id: 'TONER_C' },
]

test('mapped magenta item appears for TONER_M and other colors never do', () => {
  const ids = eligibleCompatibleInventoryItems(all, compat, 'TONER_M').map((i) => i.id)
  assert.ok(ids.includes('i-m'))
  for (const other of ['i-c', 'i-y', 'i-k']) assert.ok(!ids.includes(other))
})

test('multiple compatible SKUs stay selectable; unmapped legacy items are never compatible', () => {
  const ids = eligibleCompatibleInventoryItems(all, compat, 'TONER_M').map((i) => i.id)
  assert.deepEqual(ids.sort(), ['i-g', 'i-m'])
  assert.ok(!ids.includes('i-l'))
})

test('archived items are not eligible even with a compatibility row', () => {
  assert.deepEqual(eligibleCompatibleInventoryItems([{ ...magenta, is_active: false }], compat, 'TONER_M'), [])
})

const locations = [{ id: 'cg' }, { id: 'wh' }]
test('missing mapping is distinguished from no stock', () => {
  assert.equal(replacementInventoryStatus({ eligibleItems: [], selectedItem: null, selectedLocationId: '', locations, balances: [] }).kind, 'missing_mapping')
  assert.equal(replacementInventoryStatus({ eligibleItems: [magenta], selectedItem: null, selectedLocationId: '', locations, balances: [{ inventory_item_id: 'i-m', location_id: 'cg', quantity: 0 }] }).kind, 'no_stock')
})

test('global stock but zero at the selected location reports stock elsewhere, per-location only', () => {
  const balances = [{ inventory_item_id: 'i-m', location_id: 'cg', quantity: 0 }, { inventory_item_id: 'i-m', location_id: 'wh', quantity: 1 }]
  const status = replacementInventoryStatus({ eligibleItems: [magenta], selectedItem: magenta, selectedLocationId: 'cg', locations, balances })
  assert.equal(status.kind, 'stock_elsewhere')
  assert.deepEqual(status.elsewhere.map((r) => [r.location.id, r.quantity]), [['wh', 1]])
})

test('stock at the selected location is ok, and switching item re-evaluates from that item only', () => {
  const balances = [{ inventory_item_id: 'i-m', location_id: 'cg', quantity: 1 }, { inventory_item_id: 'i-g', location_id: 'cg', quantity: 0 }]
  const args = { eligibleItems: [magenta, generic], selectedLocationId: 'cg', locations, balances }
  assert.equal(replacementInventoryStatus({ ...args, selectedItem: magenta }).kind, 'ok')
  assert.notEqual(replacementInventoryStatus({ ...args, selectedItem: generic }).kind, 'ok')
})
