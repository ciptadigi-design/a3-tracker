export function lifecycleActionFor({ lifecycleStatus, canInitialize, canReplace }) {
  // 'baseline_known' has a real installed_counter but no factual installation date — it is still
  // eligible for Initialize (to confirm the real date), never for Replace.
  if (lifecycleStatus === 'unknown' || lifecycleStatus === 'baseline_known') return canInitialize ? 'initialize' : null
  if (lifecycleStatus === 'active') return canReplace ? 'replace' : null
  return null
}

export function resolveReplacementInventorySource(value) {
  return value === 'external_untracked' ? 'external_untracked' : 'inventory'
}

// Compatibility is explicit domain data (inventory_component_compatibilities),
// never display-name matching and never a component_id equality fallback - a
// single physical part can be compatible with several distinct component
// definitions at once (e.g. one generic item valid for all four CMYK
// positions).
export function eligibleCompatibleInventoryItems(inventoryItems, compatibilities, componentId) {
  return inventoryItems.filter((item) => item.is_active !== false && compatibilities.some((c) => c.inventory_item_id === item.id && c.component_id === componentId))
}

const stockAt = (balances, itemId, locationId) => Number(balances.find((b) => b.inventory_item_id === itemId && b.location_id === locationId)?.quantity ?? 0)

// Distinguishes the four reasons Inventory-based replacement can be unavailable so
// the modal never conflates "not mapped" with "mapped but empty" or "empty here only".
//   missing_mapping  - no active compatible item for the component
//   no_stock         - compatible items exist, none has stock in any branch location
//   stock_elsewhere  - the selected item has none at the selected location, but has stock at another
//   ok               - nothing blocking at the item/location level
// Per-location quantities come only from the posted-ledger balances passed in.
export function replacementInventoryStatus({ eligibleItems, selectedItem, selectedLocationId, locations, balances }) {
  if (!eligibleItems.length) return { kind: 'missing_mapping', elsewhere: [] }
  if (!eligibleItems.some((item) => locations.some((l) => stockAt(balances, item.id, l.id) > 0))) return { kind: 'no_stock', elsewhere: [] }
  if (selectedItem && selectedLocationId && stockAt(balances, selectedItem.id, selectedLocationId) <= 0) {
    const elsewhere = locations.filter((l) => l.id !== selectedLocationId).map((l) => ({ location: l, quantity: stockAt(balances, selectedItem.id, l.id) })).filter((row) => row.quantity > 0)
    return { kind: elsewhere.length ? 'stock_elsewhere' : 'no_stock', elsewhere }
  }
  return { kind: 'ok', elsewhere: [] }
}
