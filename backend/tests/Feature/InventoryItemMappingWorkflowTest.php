<?php

namespace Tests\Feature;

use App\Models\Account;
use App\Models\AccountMembership;
use App\Models\Branch;
use App\Models\ComponentCatalog;
use App\Models\InventoryComponentCompatibility;
use App\Models\InventoryItem;
use App\Models\InventoryLocation;
use App\Models\InventoryMovement;
use App\Models\User;
use App\Services\InventoryLedgerService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Str;
use Tests\TestCase;

// Admin mapping workflow: an existing legacy item (no component, no compatibility)
// is made selectable for Replace via PUT /inventory/items/{id} without being
// recreated. Replacement enforcement itself is covered by
// InventoryComponentCompatibilityEnforcementTest.
class InventoryItemMappingWorkflowTest extends TestCase
{
    use RefreshDatabase;

    private function fixture(): array
    {
        $account = Account::create(['code' => 'CG', 'name' => 'Cipta Grafika']);
        $branch = Branch::create(['account_id' => $account->id, 'code' => 'MAIN', 'name' => 'Main']);
        $loc = InventoryLocation::create(['account_id' => $account->id, 'branch_id' => $branch->id, 'code' => 'WH', 'name' => 'Warehouse']);
        $other = Account::create(['code' => 'OTHER', 'name' => 'Other']);
        $m = ComponentCatalog::create(['account_id' => $account->id, 'code' => 'TONER_M', 'name' => 'Toner M', 'is_active' => true]);
        $c = ComponentCatalog::create(['account_id' => $account->id, 'code' => 'TONER_C', 'name' => 'Toner C', 'is_active' => true]);
        $foreign = ComponentCatalog::create(['account_id' => $other->id, 'code' => 'F', 'name' => 'Foreign', 'is_active' => true]);
        $legacy = InventoryItem::create(['account_id' => $account->id, 'component_id' => null, 'sku' => 'ada', 'name' => 'Toner Magenta', 'unit' => 'bottle', 'minimum_stock' => 2, 'is_active' => true]);
        app(InventoryLedgerService::class)->inbound($legacy, $loc, 1, 1000, 'opening_balance', (string) Str::uuid(), 'opening');
        $owner = User::factory()->create(['status' => 'active']);
        AccountMembership::create(['account_id' => $account->id, 'user_id' => $owner->id, 'role' => 'owner', 'status' => 'active']);

        return compact('account', 'loc', 'm', 'c', 'foreign', 'legacy', 'owner');
    }

    private function save(array $f, array $extra, $user = null)
    {
        $i = $f['legacy'];

        return $this->actingAs($user ?? $f['owner'])->putJson("/api/v1/inventory/items/{$i->id}", array_merge(['account_id' => $f['account']->id, 'name' => $i->name, 'sku' => $i->sku, 'unit' => 'bottle', 'minimum_stock' => 2], $extra));
    }

    public function test_legacy_item_is_unmapped_then_mapped_without_losing_identity_stock_or_history(): void
    {
        $f = $this->fixture();
        $movements = InventoryMovement::where('inventory_item_id', $f['legacy']->id)->count();
        $this->assertSame(0, InventoryComponentCompatibility::where('inventory_item_id', $f['legacy']->id)->count());

        $this->save($f, ['compatible_component_ids' => [$f['m']->id]])->assertOk();

        $f['legacy']->refresh();
        $this->assertSame('ada', $f['legacy']->sku);
        $this->assertSame($movements, InventoryMovement::where('inventory_item_id', $f['legacy']->id)->count());
        $this->assertSame(1.0, app(InventoryLedgerService::class)->balance($f['legacy']->id, $f['loc']->id));
        $this->assertSame([(string) $f['m']->id], InventoryComponentCompatibility::where('inventory_item_id', $f['legacy']->id)->where('is_active', true)->pluck('component_id')->all());
    }

    public function test_saving_without_mapping_key_leaves_mappings_untouched_and_remap_is_idempotent(): void
    {
        $f = $this->fixture();
        $this->save($f, ['compatible_component_ids' => [$f['m']->id, $f['c']->id]])->assertOk();
        $this->save($f, ['notes' => 'x'])->assertOk();
        $this->assertSame(2, InventoryComponentCompatibility::where('inventory_item_id', $f['legacy']->id)->where('is_active', true)->count());

        $this->save($f, ['compatible_component_ids' => [$f['m']->id]])->assertOk();
        $this->assertSame(1, InventoryComponentCompatibility::where('inventory_item_id', $f['legacy']->id)->where('is_active', true)->count());
        $this->assertSame(2, InventoryComponentCompatibility::where('inventory_item_id', $f['legacy']->id)->count()); // archived, not deleted

        $this->save($f, ['compatible_component_ids' => [$f['m']->id, $f['c']->id]])->assertOk(); // reactivates, no duplicate-pair error
        $this->assertSame(2, InventoryComponentCompatibility::where('inventory_item_id', $f['legacy']->id)->where('is_active', true)->count());
    }

    public function test_foreign_tenant_component_is_rejected_and_nothing_changes(): void
    {
        $f = $this->fixture();
        $this->save($f, ['compatible_component_ids' => [$f['m']->id, $f['foreign']->id]])->assertStatus(422);
        $this->assertSame(0, InventoryComponentCompatibility::where('inventory_item_id', $f['legacy']->id)->count());
    }

    public function test_user_without_inventory_management_cannot_map(): void
    {
        $f = $this->fixture();
        $viewer = User::factory()->create(['status' => 'active']);
        AccountMembership::create(['account_id' => $f['account']->id, 'user_id' => $viewer->id, 'role' => 'viewer', 'status' => 'active']);
        $this->save($f, ['compatible_component_ids' => [$f['m']->id]], $viewer)->assertForbidden();
        $this->assertSame(0, InventoryComponentCompatibility::count());
    }

    public function test_workspace_exposes_mapping_and_mapped_item_is_compatible_only_with_its_component(): void
    {
        $f = $this->fixture();
        $this->save($f, ['compatible_component_ids' => [$f['m']->id]])->assertOk();
        $branch = Branch::where('account_id', $f['account']->id)->first();
        $rows = $this->actingAs($f['owner'])->getJson("/api/v1/accounts/{$f['account']->id}/branches/{$branch->id}/inventory")->assertOk()->json('data.compatibilities');
        $this->assertCount(1, $rows);
        $this->assertSame((string) $f['m']->id, $rows[0]['component_id']);
        $this->assertSame((string) $f['legacy']->id, $rows[0]['inventory_item_id']);
    }

    // Selecting one component never creates/keeps another; mapping changes stock, movements and ids not at all.
    public function test_mapping_one_component_does_not_map_another_and_leaves_stock_untouched(): void
    {
        $f = $this->fixture();
        $y = ComponentCatalog::create(['account_id' => $f['account']->id, 'code' => 'TONER_Y', 'name' => 'Toner Y', 'is_active' => true]);
        $movements = InventoryMovement::count();

        $this->save($f, ['compatible_component_ids' => [$f['m']->id]])->assertOk();
        $this->assertSame([(string) $f['m']->id], InventoryComponentCompatibility::where('is_active', true)->pluck('component_id')->all());
        $this->assertFalse(InventoryComponentCompatibility::where('component_id', $y->id)->exists());

        // reopening (workspace payload) returns exactly the saved ids
        $branch = Branch::where('account_id', $f['account']->id)->first();
        $ids = collect($this->actingAs($f['owner'])->getJson("/api/v1/accounts/{$f['account']->id}/branches/{$branch->id}/inventory")->assertOk()->json('data.compatibilities'))->pluck('component_id')->all();
        $this->assertSame([(string) $f['m']->id], $ids);

        // switching to Yellow only deactivates Magenta; the item, its stock and movements are untouched
        $this->save($f, ['compatible_component_ids' => [$y->id]])->assertOk();
        $this->assertSame([(string) $y->id], InventoryComponentCompatibility::where('is_active', true)->pluck('component_id')->all());
        $this->assertSame($movements, InventoryMovement::count());
        $this->assertSame(1.0, app(InventoryLedgerService::class)->balance($f['legacy']->id, $f['loc']->id));
    }
}
