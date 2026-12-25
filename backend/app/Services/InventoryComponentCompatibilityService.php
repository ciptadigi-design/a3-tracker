<?php

namespace App\Services;

use App\Models\ComponentCatalog;
use App\Models\InventoryComponentCompatibility;
use App\Models\InventoryItem;
use Illuminate\Support\Facades\DB;

// Phase 1 (additive foundation): the one place that creates a compatibility
// row, so cross-account scope is validated the same way everywhere a row is
// ever created - by tests now, and by a future admin write endpoint without
// re-deriving this logic. No HTTP route calls this yet (feature-dark).
class InventoryComponentCompatibilityService
{
    // Reuses the same global-or-owned catalog scoping ScopedReference already
    // enforces elsewhere (e.g. ComponentConfigurationService::addManual()) -
    // never a second authorization model. The compatibility row's own
    // account_id is always the inventory item's account_id: inventory_items
    // are never global, so the item is what anchors this mapping to a tenant
    // even when the component side is a global catalog entry.
    public function link(InventoryItem $item, string $componentId): InventoryComponentCompatibility
    {
        ScopedReference::activeGlobalOrOwned(ComponentCatalog::class, $componentId, $item->account_id, 'component_id');

        return InventoryComponentCompatibility::create([
            'account_id' => (string) $item->account_id,
            'inventory_item_id' => (string) $item->id,
            'component_id' => (string) $componentId,
            'is_active' => true,
        ]);
    }

    // Admin mapping write: makes the item's ACTIVE compatibility set exactly
    // $componentIds. Existing rows are reused (the (item, component) pair is
    // unique) - reactivated if archived, deactivated (never deleted) if dropped -
    // so mapping an existing legacy item never touches its id, stock, movements
    // or past replacement history. Every id goes through the same scoping as link().
    public function sync(InventoryItem $item, array $componentIds): void
    {
        $ids = array_values(array_unique(array_map('strval', $componentIds)));
        foreach ($ids as $componentId) {
            ScopedReference::activeGlobalOrOwned(ComponentCatalog::class, $componentId, $item->account_id, 'compatible_component_ids');
        }
        DB::transaction(function () use ($item, $ids) {
            $existing = InventoryComponentCompatibility::where('inventory_item_id', $item->id)->get()->keyBy('component_id');
            foreach ($ids as $componentId) {
                $row = $existing->get($componentId);
                if (! $row) {
                    $this->link($item, $componentId);
                } elseif (! $row->is_active) {
                    $row->update(['is_active' => true, 'archived_at' => null]);
                }
            }
            foreach ($existing as $componentId => $row) {
                if ($row->is_active && ! in_array((string) $componentId, $ids, true)) {
                    $row->update(['is_active' => false, 'archived_at' => now()]);
                }
            }
        });
    }
}
