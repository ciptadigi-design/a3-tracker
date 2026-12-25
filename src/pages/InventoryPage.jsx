import { useCallback, useEffect, useMemo, useState } from 'react'
import { Archive, ArrowDownToLine, ArrowRightLeft, ArrowUpFromLine, Boxes, Edit3, Eye, History, MapPin, Package, PackagePlus, Plus, RefreshCcw, Scale, ShieldCheck, ShoppingCart, Trash2 } from 'lucide-react'
import { PageHeader } from '../components/ui/PageHeader.jsx'
import { Pagination } from '../components/ui/Pagination.jsx'
import { usePagination } from '../features/pagination/usePagination.js'
import { ComponentChannelMarker } from '../features/components/ComponentChannelMarker.jsx'
import { useAuth } from '../features/auth/useAuth.js'
import { useTenant } from '../features/account/useTenant.js'
import { createUIStateKey } from '../features/uiState/uiStateKeys.js'
import { usePersistentUIState } from '../features/uiState/usePersistentUIState.js'
import { DeleteInventoryMasterDialog, InventoryItemDialog, InventoryLocationDialog, InventoryMovementDialog } from '../features/inventory/InventoryDialogs.jsx'
import { CancelInventoryPurchaseDialog, InventoryPurchaseDetailDialog, InventoryPurchaseDialog, InventoryReceiveDialog, InventorySupplierDialog } from '../features/inventory/PurchasingDialogs.jsx'
import { PurchasingPanel } from '../features/inventory/PurchasingPanel.jsx'
import { useInventoryWorkflowState } from '../features/inventory/useInventoryWorkflowState.js'
import { inventoryItemScope } from '../features/inventory/inventoryItemPresentation.js'
import { sortPhysicalStockRows } from '../features/inventory/physicalStockModel.js'
import { InventoryMovementDetailDialog } from '../features/inventory/InventoryMovementDetailDialog.jsx'
import { adjustInventoryStock, assignSupplierBranch, cancelInventoryPurchase, createInventoryPurchase, deleteInventoryItem, deleteInventoryLocation, deleteInventorySupplier, initializeInventoryStock, loadInventory, loadInventorySuppliers, receiveInventoryPurchase, saveInventoryItem, saveInventoryLocation, saveInventorySupplier, transferInventoryStock, unassignSupplierBranch } from '../services/inventory.js'
import { userErrorMessage } from '../lib/appErrors.js'
import { zonedLocalDateTimeToISOString } from '../features/machineCost/sellingPriceModel.js'

const tabs = [
  { id: 'stock', label: 'Stock', icon: Package },
  { id: 'movements', label: 'Movements', icon: History },
  { id: 'purchasing', label: 'Purchasing', icon: ShoppingCart },
  { id: 'locations', label: 'Locations', icon: MapPin },
]

const movementLabels = {
  opening_balance: 'Opening Balance', receipt: 'Receipt', issue: 'Issue', adjustment_in: 'Adjustment In',
  adjustment_out: 'Adjustment Out', transfer_in: 'Transfer In', transfer_out: 'Transfer Out',
  // M2.17.5: a real Component Replacement's outbound movement (ReplaceMachineComponent
  // -> InventoryLedgerService::outbound(..., 'replacement_consumption', ...)) rendered
  // with no visible label at all - this key was missing entirely, so
  // movementLabels[row.movement_type] silently evaluated to undefined.
  replacement_consumption: 'Component Replacement',
}

function validView(value) { return value && tabs.some((tab) => tab.id === value.tab) && typeof value.showArchived === 'boolean' }
const emptyInventoryData = (branchId = null) => ({ branchId, items: [], locations: [], balances: [], totals: [], movements: [], components: [], people: [], suppliers: [], purchases: [], purchaseLines: [], receipts: [], lastPrices: [], costHistory: [], costPositions: [] })
function quantity(value, maximumFractionDigits = 4) { return Number(value ?? 0).toLocaleString('en-US', { maximumFractionDigits }) }
const idr = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 2 })
function statusFor(total, minimum) {
  if (Number(total) <= 0) return { key: 'out', label: 'Out of Stock' }
  if (minimum != null && Number(minimum) > 0 && Number(total) <= Number(minimum)) return { key: 'low', label: 'Low Stock' }
  return { key: 'healthy', label: 'Healthy' }
}

function StockPanel({ data, showArchived, canManage, canAdjust, canTransfer, onEdit, onDelete, onOpening, onAdjust, onTransfer }) {
  const rows = data.items.filter((item) => showArchived ? !item.is_active : item.is_active)
  const pagination = usePagination(rows.length, `${data.branchId}:${showArchived}`)
  const totalByItem = new Map(data.totals.map((row) => [row.inventory_item_id, row.quantity]))
  const sortedRows = sortPhysicalStockRows(rows.map((item) => ({ item, total: totalByItem.get(item.id) ?? 0 })))
  const visibleRows = sortedRows.slice(pagination.start, pagination.end).map(({ item }) => item)
  return <>
    <div className="inventory-section-toolbar"><div><span className="card-kicker">Physical stock</span><h2>{rows.length} {showArchived ? 'archived' : 'active'} items</h2><p>Totals and location balances are derived from posted ledger movements.</p></div></div>
    {rows.length === 0 ? <div className="inventory-empty"><Package size={25} /><strong>No {showArchived ? 'archived' : 'active'} inventory items.</strong><span>{showArchived ? 'Archived item history will remain available here.' : 'Create an item, then initialize its physical opening stock.'}</span></div> : <div className="inventory-stock-list">
      <div className="inventory-stock-head"><span>Item</span><span>Component</span><span>Total</span><span>Minimum</span><span>Status</span><span>Actions</span></div>
      {visibleRows.map((item) => {
        const total = totalByItem.get(item.id) ?? 0; const status = statusFor(total, item.minimum_stock); const lastPrice = data.lastPrices.find((row) => row.inventory_item_id === item.id); const costHistory = data.costHistory.filter((row) => row.inventory_item_id === item.id).slice(0, 8)
        const itemCost = data.costPositions.filter((row) => row.inventory_item_id === item.id).reduce((summary, row) => ({ knownQuantity: summary.knownQuantity + Number(row.known_cost_quantity), unknownQuantity: summary.unknownQuantity + Number(row.unknown_cost_quantity), knownCost: summary.knownCost + Number(row.known_inventory_cost), layers: summary.layers + Number(row.cost_layer_count) }), { knownQuantity: 0, unknownQuantity: 0, knownCost: 0, layers: 0 })
        const breakdown = data.balances.filter((row) => row.inventory_item_id === item.id).map((row) => ({ ...row, location: data.locations.find((location) => location.id === row.location_id) })).filter((row) => row.location)
        return <details className={`inventory-stock-row ${item.is_active ? '' : 'archived'}`} key={item.id}>
          <summary><div className="inventory-item-identity"><span className="inventory-item-icon"><Boxes size={17} /></span><div><strong><ComponentChannelMarker code={item.components?.code ?? item.sku} name={item.name} />{item.name}</strong><span>{item.sku ? `${item.sku} · ${item.category || 'Uncategorized'}` : inventoryItemScope(item)}</span></div></div><div className="inventory-component-link">{item.components ? <><strong>{item.components.name}</strong><code>{item.components.code}</code></> : <><span className="legacy-item-badge">Legacy item</span><small title="Historical acquisition could not be linked to a specific machine component.">Unspecified component</small></>}</div><div className="inventory-quantity"><strong>{quantity(total)}</strong><span>{item.unit}</span></div><span className="inventory-minimum">{item.minimum_stock == null ? 'Not set' : `${quantity(item.minimum_stock)} ${item.unit}`}</span><span className={`stock-status stock-${status.key}`}>{status.label}</span><div className="inventory-row-actions" onClick={(event) => event.preventDefault()}>{canManage && item.is_active && <button type="button" onClick={() => onOpening(item)} title="Opening balance" aria-label={`Initialize ${item.name}`}><PackagePlus size={15} /></button>}{canAdjust && item.is_active && <button type="button" onClick={() => onAdjust(item)} title="Adjust stock" aria-label={`Adjust ${item.name}`}><Scale size={15} /></button>}{canTransfer && item.is_active && <button type="button" onClick={() => onTransfer(item)} title="Transfer stock" aria-label={`Transfer ${item.name}`}><ArrowRightLeft size={15} /></button>}{canManage && <><button type="button" onClick={() => onEdit(item)} title="Edit item" aria-label={`Edit ${item.name}`}><Edit3 size={15} /></button><button type="button" onClick={() => onDelete(item)} title="Delete item" aria-label={`Delete ${item.name}`}><Trash2 size={15} /></button></>}</div></summary>
          <div className="inventory-location-breakdown"><header><strong>Location breakdown</strong><span>Total {quantity(total)} {item.unit}</span></header>{Number(total) > 0 && <div className="inventory-cost-position"><span><strong>Inventory Cost Basis</strong><small>{quantity(itemCost.knownQuantity)} known · {quantity(itemCost.unknownQuantity)} unknown {item.unit} · {itemCost.layers} FIFO layer{itemCost.layers === 1 ? '' : 's'}</small></span><strong>{idr.format(itemCost.knownCost)} known cost</strong></div>}{lastPrice && <div className="inventory-last-purchase"><span>Last purchase evidence · {lastPrice.supplier_name_snapshot}</span><strong>{new Intl.NumberFormat('id-ID', { style: 'currency', currency: lastPrice.currency_code }).format(Number(lastPrice.unit_price))} / {lastPrice.unit_snapshot}</strong></div>}{breakdown.length ? breakdown.map((row) => <div key={row.location_id}><span><MapPin size={14} />{row.location.name}{!row.location.is_active && <small>Archived</small>}</span><strong>{quantity(row.quantity)} {item.unit}</strong></div>) : <p>No stock movements have been posted for this item.</p>}{costHistory.length > 0 && <section className="inventory-cost-history"><strong>Purchase-cost history</strong>{costHistory.map((row) => <div key={`${row.purchase_line_id}-${row.receipt_id ?? 'pending'}`}><span>{row.purchase_number} · {row.supplier_name_snapshot} · {row.purchase_date}</span><span>Ordered {quantity(row.ordered_quantity)} · Received {quantity(row.received_quantity)} {row.unit_snapshot}</span><span>{new Intl.NumberFormat('id-ID', { style: 'currency', currency: row.currency_code }).format(Number(row.unit_price))} / {row.unit_snapshot}</span><span>{row.received_at ? `${new Date(row.received_at).toLocaleDateString('id-ID')} · ${row.location_name}` : 'Not received'}</span></div>)}</section>}</div>
        </details>
      })}
    </div>}{rows.length > 0 && <Pagination total={rows.length} {...pagination} onPageChange={pagination.setPage} onPageSizeChange={pagination.setPageSize} label="inventory items" />}
  </>
}

function MovementPanel({ data, timezone, onView }) {
  const [filters, setFilters] = useState({ item: '', location: '', type: '' })
  const filtered = data.movements.filter((row) => (!filters.item || row.inventory_item_id === filters.item) && (!filters.location || row.location_id === filters.location) && (!filters.type || row.movement_type === filters.type))
  const pagination = usePagination(filtered.length, `${data.branchId}:${filters.item}:${filters.location}:${filters.type}`)
  const visibleRows = filtered.slice(pagination.start, pagination.end)
  const formatter = useMemo(() => new Intl.DateTimeFormat('id-ID', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }), [timezone])
  return <>
    <div className="movement-filter-bar" aria-label="Movement filters"><label><span>Item</span><select value={filters.item} onChange={(event) => setFilters((current) => ({ ...current, item: event.target.value }))}><option value="">All items</option>{data.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><label><span>Location</span><select value={filters.location} onChange={(event) => setFilters((current) => ({ ...current, location: event.target.value }))}><option value="">All locations</option>{data.locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}</select></label><label><span>Movement type</span><select value={filters.type} onChange={(event) => setFilters((current) => ({ ...current, type: event.target.value }))}><option value="">All types</option>{Object.entries(movementLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label></div>
    {filtered.length === 0 ? <div className="inventory-empty"><History size={25} /><strong>No movements match this view.</strong><span>Posted opening balances, adjustments, and transfers appear chronologically.</span></div> : <><div className="inventory-movement-list">{visibleRows.map((row) => {
      const positive = Number(row.quantity) > 0
      return <article key={row.movement_id}><span className={`movement-direction ${positive ? 'movement-in' : 'movement-out'}`}>{positive ? <ArrowDownToLine size={17} /> : <ArrowUpFromLine size={17} />}</span><div className="movement-primary"><strong><ComponentChannelMarker code={row.sku} name={row.item_name} />{row.item_name}</strong><span>{movementLabels[row.movement_type]}</span></div><div><span>Quantity</span><strong className={positive ? 'quantity-positive' : 'quantity-negative'}>{positive ? '+' : ''}{quantity(row.quantity)} {row.unit_snapshot}</strong></div><div><span>Location</span><strong>{row.location_name}</strong></div>{/* M2.17.5.1: a genuinely null PIC (e.g. every pre-M2.17.5 receipt movement) rendered as visually broken blank whitespace here - the Receiving list and the movement detail modal already fell back to "Not recorded", this was the one remaining list missing it. */}<div><span>PIC</span><strong>{row.operational_person_name_snapshot || 'Not recorded'}</strong></div><div><span>Time</span><strong>{formatter.format(new Date(row.occurred_at))}</strong></div><button className="movement-detail-action" type="button" onClick={() => onView(row)} aria-label="View movement details" title="View movement details"><Eye size={16} /></button></article>
    })}</div><Pagination total={filtered.length} {...pagination} onPageChange={pagination.setPage} onPageSizeChange={pagination.setPageSize} label="inventory movements" /></>}
  </>
}

function LocationsPanel({ locations, showArchived, canManage, onEdit, onDelete }) {
  const visible = locations.filter((location) => showArchived ? !location.is_active : location.is_active)
  return visible.length === 0 ? <div className="inventory-empty"><MapPin size={25} /><strong>No {showArchived ? 'archived' : 'active'} locations in this Branch.</strong><span>Locations represent real physical stock points owned by the global Branch context.</span></div> : <div className="inventory-location-list">{visible.map((location) => <article className={location.is_active ? '' : 'archived'} key={location.id}><span className="inventory-item-icon"><MapPin size={18} /></span><div><strong>{location.name}</strong><span>{location.code} · {location.branches?.name}</span>{location.notes && <small>{location.notes}</small>}</div>{!location.is_active && <span className="scope-pill archived"><Archive size={12} />Archived</span>}{canManage && <div className="inventory-row-actions"><button type="button" onClick={() => onEdit(location)} aria-label={`Edit ${location.name}`}><Edit3 size={15} /></button><button type="button" onClick={() => onDelete(location)} aria-label={`Delete ${location.name}`}><Trash2 size={15} /></button></div>}</article>)}</div>
}

export function InventoryPage({ navigate }) {
  const { user } = useAuth(); const { account, branch, branches, membership, can } = useTenant()
  const canManage = can('inventory.items.manage')
  const canAdjust = can('inventory.adjust')
  const canTransfer = can('inventory.transfer')
  const canCreatePurchase = can('inventory.purchase.create')
  const canReceiveGoods = can('inventory.receive')
  const viewKey = createUIStateKey({ userId: user.id, accountId: account.id, feature: 'inventory-view', entityId: 'workspace' })
  const viewState = usePersistentUIState({ uiStateKey: viewKey, initialValue: { tab: 'stock', showArchived: false }, validate: validView })
  const { workflow, open: openWorkflow, close: closeWorkflow } = useInventoryWorkflowState({ userId: user.id, accountId: account.id, branchId: branch?.id })
  const [loadedData, setData] = useState(() => emptyInventoryData())
  const data = loadedData.branchId === branch?.id ? loadedData : emptyInventoryData(branch?.id)
  const [loading, setLoading] = useState(true); const [error, setError] = useState(null); const [notice, setNotice] = useState(null)
  // M2.17.4.1: Supplier Master follows the same branch-eligibility projection as the
  // purchase picker (data.suppliers), so both re-fetch whenever the active branch
  // changes. `allAccountSuppliers` is a separate, lazily-loaded, unfiltered list used
  // only by the "attach existing supplier" admin workflow (see AttachExistingSupplier),
  // never rendered as the normal Supplier Master list.
  const [accountSuppliers, setAccountSuppliers] = useState([])
  const [allAccountSuppliers, setAllAccountSuppliers] = useState(null)
  // M2.17.4.2: refresh() (core stock/movements/locations/purchases) and
  // refreshSuppliers() (the Suppliers panel) are independent requests gated on the
  // same account/branch context, but a transient failure in either one used to set
  // the SAME `error` state - which fatally blocked the whole workspace (Part A) and,
  // even after "Try again" (which only retried refresh()) cleared that shared error,
  // left the supplier list silently stuck empty (Part B's "0 active suppliers"), since
  // refreshSuppliers() was never actually retried. Each request now owns its own error
  // state, and any manual retry re-attempts both.
  const [supplierError, setSupplierError] = useState(null)
  const refreshSuppliers = useCallback(async () => {
    if (!canManage || !branch?.id) return
    setSupplierError(null)
    try { setAccountSuppliers(await loadInventorySuppliers({ accountId: account.id, branchId: branch.id })) } catch (loadError) { setSupplierError(loadError) }
  }, [account.id, branch?.id, canManage])
  const loadAllAccountSuppliers = useCallback(async () => { if (!canManage || !branch?.id) return []; const all = await loadInventorySuppliers({ accountId: account.id, branchId: branch.id, includeIneligible: true }); setAllAccountSuppliers(all); return all }, [account.id, branch?.id, canManage])
  const refresh = useCallback(async () => {
    if (!branch?.id) { setData(emptyInventoryData()); setError(null); setLoading(false); return }
    setLoading(true); setError(null)
    try { setData(await loadInventory({ accountId: account.id, branchId: branch.id, includeArchived: canManage })) } catch (loadError) { setError(loadError) } finally { setLoading(false) }
  }, [account.id, branch?.id, canManage])
  const reloadAll = useCallback(() => { refresh(); refreshSuppliers() }, [refresh, refreshSuppliers])
  useEffect(() => { refresh() }, [refresh])
  useEffect(() => { refreshSuppliers() }, [refreshSuppliers])
  useEffect(() => { setAllAccountSuppliers(null) }, [branch?.id])
  async function completed(message) { setNotice(message); await refresh() }
  async function completedSupplier(message) { setNotice(message); await refreshSuppliers() }
  async function saveItem(values) { await saveInventoryItem({ accountId: account.id, itemId: workflow.inventoryItemId, values }); await completed('Inventory item saved.') }
  async function createItemFromPurchase(values) {
    const item = await saveInventoryItem({ accountId: account.id, itemId: null, values })
    setData((current) => ({ ...current, items: [...current.items, item].sort((left, right) => left.name.localeCompare(right.name)) }))
    setNotice('Inventory item created and selected. Purchase draft preserved; stock remains unchanged.')
    return item
  }
  async function saveLocation(values) { await saveInventoryLocation({ accountId: account.id, locationId: workflow.locationId, values: { ...values, branchId: branch.id } }); await completed('Inventory location saved.') }
  async function saveSupplier(values) { await saveInventorySupplier({ accountId: account.id, supplierId: workflow.supplierId, values }); await completedSupplier('Supplier saved.') }
  async function assignBranch(supplierId, branchId) { await assignSupplierBranch({ supplierId, branchId }); await refreshSuppliers(); if (allAccountSuppliers) await loadAllAccountSuppliers() }
  async function unassignBranch(supplierId, branchId) { await unassignSupplierBranch({ supplierId, branchId }); await refreshSuppliers(); if (allAccountSuppliers) await loadAllAccountSuppliers() }
  async function createPurchase(values, clientRequestId) { await createInventoryPurchase({ accountId: account.id, branchId: branch.id, values, clientRequestId }); await completed('Purchase created. Stock remains unchanged until receiving.') }
  async function receivePurchase(values, clientRequestId) {
    const location = data.locations.find((candidate) => candidate.id === values.locationId)
    const locationBranch = branches.find((candidate) => candidate.id === location?.branch_id)
    const operationalTimezone = locationBranch?.timezone || account.default_timezone || 'UTC'
    await receiveInventoryPurchase({ accountId: account.id, purchaseId: workflow.purchaseId, values: { ...values, receivedAt: zonedLocalDateTimeToISOString(values.receivedAt, operationalTimezone) }, clientRequestId })
    await completed('Goods received and inventory stock increased atomically.')
  }
  async function cancelPurchase(reason, clientRequestId) { await cancelInventoryPurchase({ accountId: account.id, purchaseId: workflow.purchaseId, reason, clientRequestId }); await completed('Purchase cancelled. Existing receipt history and stock were not changed.') }
  async function submitMovement(values, clientRequestId) {
    const locationId = values.locationId || values.sourceLocationId
    const location = data.locations.find((candidate) => candidate.id === locationId)
    const locationBranch = branches.find((candidate) => candidate.id === location?.branch_id)
    const operationalTimezone = locationBranch?.timezone || account.default_timezone || 'UTC'
    const normalized = workflow.type === 'stock:opening'
      ? { ...values, occurredAt: zonedLocalDateTimeToISOString(values.occurredAt, operationalTimezone) }
      : values
    if (workflow.type === 'stock:opening') await initializeInventoryStock({ accountId: account.id, values: normalized, clientRequestId })
    else if (workflow.type === 'stock:adjustment') await adjustInventoryStock({ accountId: account.id, values: normalized, clientRequestId })
    else await transferInventoryStock({ accountId: account.id, values: normalized, clientRequestId })
    await completed(workflow.type === 'stock:transfer' ? 'Stock transferred atomically.' : 'Inventory movement posted.')
  }
  async function removeMaster() {
    if (workflow.type === 'item:delete') { await deleteInventoryItem({ accountId: account.id, itemId: workflow.inventoryItemId }); await completed('Unreferenced inventory master deleted.'); return }
    if (workflow.type === 'location:delete') { await deleteInventoryLocation({ accountId: account.id, locationId: workflow.locationId }); await completed('Unreferenced inventory master deleted.'); return }
    await deleteInventorySupplier({ accountId: account.id, supplierId: workflow.supplierId })
    await completedSupplier('Unreferenced inventory master deleted.')
  }
  const activeItems = data.items.filter((item) => item.is_active); const activeLocations = data.locations.filter((location) => location.is_active)
  const workflowItem = data.items.find((item) => item.id === workflow.inventoryItemId) ?? null
  const workflowLocation = data.locations.find((location) => location.id === workflow.locationId) ?? null
  const workflowSupplier = accountSuppliers.find((supplier) => supplier.id === workflow.supplierId) ?? null
  const workflowPurchase = data.purchases.find((purchase) => purchase.purchase_id === workflow.purchaseId) ?? null
  const workflowPurchaseLines = data.purchaseLines.filter((line) => line.purchase_id === workflow.purchaseId)
  const workflowMovement = data.movements.find((movement) => movement.movement_id === workflow.movementId) ?? null
  const relatedMovement = workflowMovement?.transfer_id ? data.movements.find((movement) => movement.transfer_id === workflowMovement.transfer_id && movement.movement_id !== workflowMovement.movement_id) ?? null : null

  useEffect(() => {
    if (loading || error || !workflow.type) return
    let staleMessage = null
    if (!canManage && !canAdjust && !canTransfer && !canCreatePurchase && !canReceiveGoods && !['purchase:detail', 'movement:detail'].includes(workflow.type)) staleMessage = 'The saved Inventory workflow was closed because your current role cannot manage inventory.'
    else if ((workflow.type.startsWith('item:') && workflow.type !== 'item:create') && !workflowItem) staleMessage = 'The saved inventory item workflow is no longer available and was closed safely.'
    else if (workflow.type.startsWith('item:') && workflow.entityActiveAtOpen === true && !workflowItem?.is_active) staleMessage = 'The saved inventory item workflow was closed because the item was archived.'
    else if ((workflow.type.startsWith('location:') && workflow.type !== 'location:create') && !workflowLocation) staleMessage = 'The saved inventory location workflow is no longer available and was closed safely.'
    else if (workflow.type.startsWith('location:') && workflow.entityActiveAtOpen === true && !workflowLocation?.is_active) staleMessage = 'The saved inventory location workflow was closed because the location was archived.'
    else if (workflow.type.startsWith('stock:') && (!workflowItem || !workflowItem.is_active)) staleMessage = 'The saved stock workflow referenced an unavailable or archived item and was closed safely.'
    else if ((workflow.type.startsWith('supplier:') && workflow.type !== 'supplier:create') && !workflowSupplier) staleMessage = 'The saved supplier workflow is no longer available and was closed safely.'
    else if (workflow.type.startsWith('supplier:') && workflow.entityActiveAtOpen === true && !workflowSupplier?.is_active) staleMessage = 'The saved supplier workflow was closed because the supplier was archived.'
    else if ((workflow.type.startsWith('purchase:') && workflow.type !== 'purchase:create') && !workflowPurchase) staleMessage = 'The saved purchase workflow is no longer available and was closed safely.'
    else if (workflow.type === 'movement:detail' && !workflowMovement) staleMessage = 'The saved movement detail is no longer available and was closed safely.'
    else if (workflow.type === 'purchase:receive' && ['received', 'cancelled'].includes(workflowPurchase?.status)) staleMessage = 'The saved receiving workflow was closed because the purchase is no longer receivable.'
    if (staleMessage) { closeWorkflow(); setNotice(staleMessage) }
  }, [canAdjust, canCreatePurchase, canManage, canReceiveGoods, canTransfer, closeWorkflow, error, loading, workflow.entityActiveAtOpen, workflow.type, workflowItem, workflowLocation, workflowMovement, workflowPurchase, workflowSupplier])

  const movementKind = workflow.type?.startsWith('stock:') ? workflow.type.slice('stock:'.length) : null
  const branchTimezone = branch?.timezone || account.default_timezone || 'UTC'
  if (!branch) return <div className="page-stack inventory-page">
    <PageHeader eyebrow={`${account.name} · Inventory`} title="Inventory" description="Create the first branch before setting up inventory locations and stock." />
    <section className="starting-state glass-surface"><div><span className="card-kicker">Workspace setup</span><h3>No branches yet</h3><p>Inventory is ready after a workspace owner creates the first branch.</p></div>{can('settings.view') && <button className="primary-button" type="button" onClick={() => navigate?.('/settings')}>Open Settings</button>}</section>
  </div>
  return <div className="page-stack inventory-page">
    <PageHeader eyebrow={`${account.name} · Inventory`} title="Inventory" description="Auditable physical stock by item and location, derived from an immutable movement ledger." action={canManage ? <div className="page-header-actions"><button className="secondary-button" type="button" onClick={() => openWorkflow('location:create')}><MapPin size={16} />Add location</button><button className="primary-button" type="button" onClick={() => openWorkflow('item:create')}><Plus size={17} />Add item</button></div> : null} />
    {!canManage && <div className="permission-banner"><ShieldCheck size={18} /><span>Your {membership?.role} role can read current stock and immutable history. Available actions reflect your current workspace permissions.</span></div>}
    {notice && <div className="success-banner" role="status"><span>{notice}</span><button type="button" onClick={() => setNotice(null)}>Dismiss</button></div>}
    {error && <div className="embedded-error" role="alert"><strong>Inventory could not be loaded.</strong><span>{userErrorMessage(error, 'Inventory data is temporarily unavailable.')}</span><button className="secondary-button" type="button" onClick={reloadAll}>Try again</button></div>}
    <section className="inventory-shell glass-surface">
      <div className="inventory-tabs" role="tablist" aria-label="Inventory sections">{tabs.map((tab) => <button key={tab.id} type="button" role="tab" aria-selected={viewState.value.tab === tab.id} className={viewState.value.tab === tab.id ? 'selected' : ''} onClick={() => viewState.setUIState((current) => ({ ...current, tab: tab.id }))}><tab.icon size={16} />{tab.label}{tab.id === 'movements' && <span>{data.movements.length}</span>}</button>)}<button className="inventory-refresh" type="button" onClick={reloadAll} disabled={loading} aria-label="Refresh inventory"><RefreshCcw className={loading ? 'spin' : ''} size={17} /></button></div>
      {canManage && ['stock', 'locations'].includes(viewState.value.tab) && <div className="inventory-record-toggle"><button className={!viewState.value.showArchived ? 'selected' : ''} onClick={() => viewState.setUIState((current) => ({ ...current, showArchived: false }))}>Active</button><button className={viewState.value.showArchived ? 'selected' : ''} onClick={() => viewState.setUIState((current) => ({ ...current, showArchived: true }))}>Archived</button></div>}
      <div className="inventory-content">{loading ? <div className="inventory-empty"><RefreshCcw className="spin" size={25} /><strong>Loading inventory ledger…</strong></div> : !error && <>
        {viewState.value.tab === 'stock' && <StockPanel data={data} showArchived={viewState.value.showArchived} canManage={canManage} canAdjust={canAdjust} canTransfer={canTransfer} onEdit={(item) => openWorkflow('item:edit', { inventoryItemId: item.id, entityActiveAtOpen: item.is_active })} onDelete={(item) => openWorkflow('item:delete', { inventoryItemId: item.id, entityActiveAtOpen: item.is_active })} onOpening={(item) => openWorkflow('stock:opening', { inventoryItemId: item.id, entityActiveAtOpen: true })} onAdjust={(item) => openWorkflow('stock:adjustment', { inventoryItemId: item.id, entityActiveAtOpen: true })} onTransfer={(item) => openWorkflow('stock:transfer', { inventoryItemId: item.id, entityActiveAtOpen: true })} />}
        {viewState.value.tab === 'movements' && <MovementPanel key={branch.id} data={data} timezone={branchTimezone} onView={(movement) => openWorkflow('movement:detail', { movementId: movement.movement_id })} />}
        {viewState.value.tab === 'purchasing' && <PurchasingPanel userId={user.id} account={account} branchId={branch.id} branches={branches} data={data} suppliers={accountSuppliers} suppliersError={supplierError} onRetrySuppliers={refreshSuppliers} canManage={canManage} canCreatePurchase={canCreatePurchase} onCreateSupplier={() => openWorkflow('supplier:create')} onEditSupplier={(supplier) => openWorkflow('supplier:edit', { supplierId: supplier.id, entityActiveAtOpen: supplier.is_active })} onDeleteSupplier={(supplier) => openWorkflow('supplier:delete', { supplierId: supplier.id, entityActiveAtOpen: supplier.is_active })} onAssignBranch={assignBranch} onUnassignBranch={unassignBranch} onCreatePurchase={() => openWorkflow('purchase:create')} onOpenPurchase={(purchase) => openWorkflow('purchase:detail', { purchaseId: purchase.purchase_id })} />}
        {viewState.value.tab === 'locations' && <LocationsPanel locations={data.locations} showArchived={viewState.value.showArchived} canManage={canManage} onEdit={(location) => openWorkflow('location:edit', { locationId: location.id, entityActiveAtOpen: location.is_active })} onDelete={(location) => openWorkflow('location:delete', { locationId: location.id, entityActiveAtOpen: location.is_active })} />}
      </>}</div>
    </section>
    {!loading && canManage && workflow.type === 'item:create' && <InventoryItemDialog account={account} components={data.components} onClose={closeWorkflow} onSave={saveItem} />}
    {!loading && canManage && workflow.type === 'item:edit' && workflowItem && <InventoryItemDialog account={account} item={workflowItem} components={data.components} compatibilities={data.compatibilities ?? []} onClose={closeWorkflow} onSave={saveItem} />}
    {!loading && canManage && workflow.type === 'location:create' && <InventoryLocationDialog account={account} branch={branch} onClose={closeWorkflow} onSave={saveLocation} />}
    {!loading && canManage && workflow.type === 'location:edit' && workflowLocation && <InventoryLocationDialog account={account} branch={branch} location={workflowLocation} onClose={closeWorkflow} onSave={saveLocation} />}
    {!loading && ((movementKind === 'opening' && canManage) || (movementKind === 'adjustment' && canAdjust) || (movementKind === 'transfer' && canTransfer)) && workflowItem?.is_active && <InventoryMovementDialog kind={movementKind} account={account} branchId={branch.id} timezone={branchTimezone} item={workflowItem} items={activeItems} locations={activeLocations} people={data.people} balances={data.balances} onClose={closeWorkflow} onSubmit={submitMovement} />}
    {!loading && canManage && workflow.type === 'item:delete' && workflowItem && <DeleteInventoryMasterDialog kind="inventory item" label={workflowItem.name} onClose={closeWorkflow} onDelete={removeMaster} />}
    {!loading && canManage && workflow.type === 'location:delete' && workflowLocation && <DeleteInventoryMasterDialog kind="location" label={workflowLocation.name} onClose={closeWorkflow} onDelete={removeMaster} />}
    {!loading && canManage && workflow.type === 'supplier:create' && <InventorySupplierDialog account={account} branches={branches} branchId={branch.id} allSuppliers={allAccountSuppliers} onLoadAllSuppliers={loadAllAccountSuppliers} onAssignBranch={assignBranch} visibleSupplierIds={new Set(accountSuppliers.map((supplier) => supplier.id))} onClose={closeWorkflow} onSave={saveSupplier} />}
    {!loading && canManage && workflow.type === 'supplier:edit' && workflowSupplier && <InventorySupplierDialog account={account} supplier={workflowSupplier} onClose={closeWorkflow} onSave={saveSupplier} />}
    {!loading && canManage && workflow.type === 'supplier:delete' && workflowSupplier && <DeleteInventoryMasterDialog kind="supplier" label={workflowSupplier.name} onClose={closeWorkflow} onDelete={removeMaster} />}
    {!loading && canCreatePurchase && workflow.type === 'purchase:create' && <InventoryPurchaseDialog account={account} branchId={branch.id} timezone={branchTimezone} suppliers={data.suppliers.filter((supplier) => supplier.is_active)} items={activeItems} components={data.components} onClose={closeWorkflow} onCreate={createPurchase} onCreateItem={createItemFromPurchase} />}
    {!loading && workflow.type === 'purchase:detail' && workflowPurchase && <InventoryPurchaseDetailDialog purchase={workflowPurchase} lines={workflowPurchaseLines} canManage={canManage} canReceive={canReceiveGoods} onClose={closeWorkflow} onReceive={() => openWorkflow('purchase:receive', { purchaseId: workflowPurchase.purchase_id })} onCancel={() => openWorkflow('purchase:cancel', { purchaseId: workflowPurchase.purchase_id })} />}
    {!loading && canReceiveGoods && workflow.type === 'purchase:receive' && workflowPurchase && <InventoryReceiveDialog account={account} branchId={branch.id} timezone={branchTimezone} purchase={workflowPurchase} lines={workflowPurchaseLines} locations={activeLocations} people={data.people} onClose={closeWorkflow} onReceive={receivePurchase} />}
    {!loading && canManage && workflow.type === 'purchase:cancel' && workflowPurchase && <CancelInventoryPurchaseDialog account={account} branchId={branch.id} purchase={workflowPurchase} onClose={closeWorkflow} onCancel={cancelPurchase} />}
    {!loading && workflow.type === 'movement:detail' && workflowMovement && <InventoryMovementDetailDialog movement={workflowMovement} relatedMovement={relatedMovement} timezone={branchTimezone} onClose={closeWorkflow} />}
  </div>
}
