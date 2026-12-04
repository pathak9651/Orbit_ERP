import { useEffect, useRef, useState } from 'react'
import Footer from '../layout/Footer.jsx'
import Pagination from '../common/Pagination.jsx'
import { createInventoryItem, createInventoryTransaction, deleteInventoryItem, getInventory, getInventoryForecast, getInventoryTransactions, previewInventoryTotal, updateInventoryItem } from '../../services/api.js'

const EMPTY_FORM = { name: '', category: '', sku: '', quantity: 0, openingUnitPrice: '', reorderLevel: 5, unit: 'units', location: '', supplier: '', description: '', purchaseDepartmentId: '', salesDepartmentId: '' }
const ITEM_PRESETS = [
  { label: 'Stationery', values: { category: 'Stationery', unit: 'packs', reorderLevel: 10 } },
  { label: 'Electronics', values: { category: 'Electronics', unit: 'pieces', reorderLevel: 2 } },
  { label: 'Packaging', values: { category: 'Packaging', unit: 'boxes', reorderLevel: 5 } },
]

function readInventoryPreferences(key) {
  if (typeof window === 'undefined') return {}
  try { return JSON.parse(window.localStorage.getItem(key) || '{}') }
  catch { return {} }
}

function formatInventoryMoney(value) {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(Number(value) || 0)
}

function DemandBars({ title, values, range = false }) {
  const max = Math.max(1, ...values.map((value) => range ? value.p90 : value.demand))
  return <div className="inventory-forecast-chart" role="img" aria-label={title}>
    <strong>{title}</strong>
    <div className="inventory-forecast-bars">{values.map((value) => {
      const lower = range ? Math.max(0, (value.p10 / max) * 100) : 0
      const upper = range ? Math.max(lower, (value.p90 / max) * 100) : Math.max(2, (value.demand / max) * 100)
      const median = range ? Math.max(1, (value.p50 / max) * 100) : upper
      return <span className={`inventory-forecast-bar ${range ? 'is-prediction' : ''}`} key={value.date} title={`${value.date}: ${range ? `P10 ${value.p10}, median ${value.p50}, P90 ${value.p90}` : `${value.demand} sold`}`}>
        <i style={range ? { bottom: `${lower}%`, height: `${upper - lower}%` } : { height: `${upper}%` }} />
        {range && <b style={{ bottom: `${median}%` }} />}
      </span>
    })}</div>
    <div className="inventory-forecast-chart-legend"><span>{range ? 'P10–P90 range, median marker' : 'Daily units sold'}</span><span>{values[0]?.date} — {values.at(-1)?.date}</span></div>
  </div>
}

/** Presents office inventory, current availability, and items that need reordering. */
export default function InventoryManagementPage({ user }) {
  const isAdmin = user?.role === 'admin'
  const preferencesKey = `orbit.inventory.formPreferences.${user?.id || user?._id || 'workspace'}`
  const [preferences, setPreferences] = useState(() => readInventoryPreferences(preferencesKey))
  const [items, setItems] = useState([])
  const [summary, setSummary] = useState({ totalItems: 0, lowStockItems: 0, outOfStockItems: 0 })
  const [categories, setCategories] = useState([])
  const [departments, setDepartments] = useState([])
  const [transactions, setTransactions] = useState([])
  const [transactionPagination, setTransactionPagination] = useState(null)
  const [transactionPage, setTransactionPage] = useState(1)
  const [transactionTarget, setTransactionTarget] = useState(null)
  const [transactionForm, setTransactionForm] = useState({ type: 'purchase', quantity: 1, unitPrice: '', counterparty: '', reference: '', notes: '' })
  const [openingTotalPreview, setOpeningTotalPreview] = useState(null)
  const [movementTotalPreview, setMovementTotalPreview] = useState(null)
  const [rememberItemDefaults, setRememberItemDefaults] = useState(() => Boolean(readInventoryPreferences(preferencesKey).rememberItemDefaults))
  const [rememberTransactionDefaults, setRememberTransactionDefaults] = useState(() => Boolean(readInventoryPreferences(preferencesKey).rememberTransactionDefaults))
  const [pagination, setPagination] = useState(null)
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('')
  const [status, setStatus] = useState('all')
  const [form, setForm] = useState(EMPTY_FORM)
  const [editingId, setEditingId] = useState('')
  const [isFormOpen, setIsFormOpen] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [forecastTarget, setForecastTarget] = useState(null)
  const [forecastResult, setForecastResult] = useState(null)
  const [forecastLoading, setForecastLoading] = useState(false)
  const [forecastError, setForecastError] = useState('')
  const forecastRequestId = useRef(0)
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    let active = true
    const timer = window.setTimeout(async () => {
      setIsLoading(true)
      try {
        const result = await getInventory({ page, search, category, status })
        if (!active) return
        const nextDepartments = result.departments || []
        setItems(result.items || [])
        setSummary(result.summary || { totalItems: 0, lowStockItems: 0, outOfStockItems: 0 })
        setCategories(result.categories || [])
        setDepartments(nextDepartments)
        setForm((current) => current.purchaseDepartmentId || !nextDepartments.length ? current : { ...current, purchaseDepartmentId: nextDepartments.find((department) => /purchas/i.test(department.name))?._id || '', salesDepartmentId: nextDepartments.find((department) => /sales?/i.test(department.name))?._id || '' })
        setPagination(result.pagination || null)
        setError('')
      } catch (loadError) {
        if (active) setError(loadError.message || 'Could not load office inventory.')
      } finally { if (active) setIsLoading(false) }
    }, search ? 250 : 0)
    return () => { active = false; window.clearTimeout(timer) }
  }, [page, search, category, status, refreshKey])

  useEffect(() => {
    let active = true
    getInventoryTransactions({ page: transactionPage }).then((result) => {
      if (!active) return
      setTransactions(result.transactions || [])
      setTransactionPagination(result.pagination || null)
    }).catch((loadError) => { if (active) setError(loadError.message || 'Could not load inventory transactions.') })
    return () => { active = false }
  }, [transactionPage, refreshKey])

  useEffect(() => {
    const quantity = Number(form.quantity)
    const unitPrice = Number(form.openingUnitPrice)
    if (!isFormOpen || editingId || form.quantity === '' || form.openingUnitPrice === '' || !Number.isInteger(quantity) || quantity < 0 || !Number.isFinite(unitPrice) || unitPrice < 0) {
      setOpeningTotalPreview(null)
      return undefined
    }
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        const result = await previewInventoryTotal({ quantity, unitPrice })
        if (active) setOpeningTotalPreview(result.totalAmount)
      } catch { if (active) setOpeningTotalPreview(null) }
    }, 150)
    return () => { active = false; window.clearTimeout(timer) }
  }, [form.quantity, form.openingUnitPrice, isFormOpen, editingId])

  useEffect(() => {
    const quantity = Number(transactionForm.quantity)
    const unitPrice = Number(transactionForm.unitPrice)
    if (!transactionTarget || transactionForm.quantity === '' || transactionForm.unitPrice === '' || !Number.isInteger(quantity) || quantity < 1 || !Number.isFinite(unitPrice) || unitPrice < 0) {
      setMovementTotalPreview(null)
      return undefined
    }
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        const result = await previewInventoryTotal({ quantity, unitPrice })
        if (active) setMovementTotalPreview(result.totalAmount)
      } catch { if (active) setMovementTotalPreview(null) }
    }, 150)
    return () => { active = false; window.clearTimeout(timer) }
  }, [transactionTarget, transactionForm.quantity, transactionForm.unitPrice])

  function startCreate() {
    setEditingId('')
    setForm({ ...EMPTY_FORM, ...(rememberItemDefaults ? preferences.itemDefaults : {}), purchaseDepartmentId: preferences.itemDefaults?.purchaseDepartmentId || departments.find((department) => /purchas/i.test(department.name))?._id || '', salesDepartmentId: preferences.itemDefaults?.salesDepartmentId || departments.find((department) => /sales?/i.test(department.name))?._id || '' })
    setError('')
    setNotice('')
    setIsFormOpen(true)
  }

  function startEdit(item) {
    setEditingId(item.id)
    setForm({ name: item.name, category: item.category, sku: item.sku || '', quantity: item.quantity, openingUnitPrice: '', reorderLevel: item.reorderLevel, unit: item.unit || 'units', location: item.location || '', supplier: item.supplier || '', description: item.description || '', purchaseDepartmentId: item.purchaseDepartment?._id || '', salesDepartmentId: item.salesDepartment?._id || '' })
    setError('')
    setNotice('')
    setIsFormOpen(true)
  }

  function applyItemPreset(preset) {
    setForm((current) => ({ ...current, ...preset.values }))
  }

  function copyItemDetails(itemId) {
    const source = items.find((item) => item.id === itemId)
    if (!source) return
    setForm((current) => ({ ...current, category: source.category, reorderLevel: source.reorderLevel, unit: source.unit, location: source.location || '', supplier: source.supplier || '', description: source.description || '', purchaseDepartmentId: source.purchaseDepartment?._id || current.purchaseDepartmentId, salesDepartmentId: source.salesDepartment?._id || current.salesDepartmentId }))
  }

  function savePreferences(nextPreferences) {
    setPreferences(nextPreferences)
    try { window.localStorage.setItem(preferencesKey, JSON.stringify(nextPreferences)) }
    catch { /* Browser storage may be unavailable; the current form still works. */ }
  }

  function startTransaction(item) {
    const type = isAdmin || /purchas/i.test(user.department?.name || '') ? 'purchase' : 'sale'
    const saved = rememberTransactionDefaults ? preferences.transactionDefaults?.[type] || {} : {}
    setTransactionTarget(item)
    setTransactionForm({ type, quantity: 1, unitPrice: '', counterparty: '', reference: '', notes: '', ...saved })
  }

  async function saveTransaction(event) {
    event.preventDefault()
    setError('')
    setBusy(true)
    const details = { ...transactionForm, quantity: Number(transactionForm.quantity), unitPrice: Number(transactionForm.unitPrice) }
    try {
      await createInventoryTransaction(transactionTarget.id, details)
      const nextPreferences = {
        ...preferences,
        rememberTransactionDefaults,
        transactionDefaults: rememberTransactionDefaults ? { ...preferences.transactionDefaults, [details.type]: { unitPrice: String(details.unitPrice), counterparty: details.counterparty, reference: details.reference, notes: details.notes } } : preferences.transactionDefaults,
      }
      savePreferences(nextPreferences)
      setTransactionTarget(null)
      setTransactionForm({ type: 'purchase', quantity: 1, unitPrice: '', counterparty: '', reference: '', notes: '' })
      setNotice('Inventory transaction recorded.')
      setRefreshKey((value) => value + 1)
    } catch (saveError) { setError(saveError.message || 'Could not record the inventory transaction.') }
    finally { setBusy(false) }
  }

  async function saveItem(event) {
    event.preventDefault()
    setError('')
    setNotice('')
    setBusy(true)
    const details = { ...form, quantity: Number(form.quantity), openingUnitPrice: editingId ? 0 : form.openingUnitPrice === '' ? null : Number(form.openingUnitPrice), reorderLevel: Number(form.reorderLevel) }
    try {
      if (editingId) await updateInventoryItem(editingId, details)
      else await createInventoryItem(details)
      const nextPreferences = {
        ...preferences,
        rememberItemDefaults,
        itemDefaults: rememberItemDefaults ? { category: form.category, openingUnitPrice: form.openingUnitPrice, reorderLevel: form.reorderLevel, unit: form.unit, location: form.location, supplier: form.supplier, description: form.description, purchaseDepartmentId: form.purchaseDepartmentId, salesDepartmentId: form.salesDepartmentId } : preferences.itemDefaults,
      }
      savePreferences(nextPreferences)
      setIsFormOpen(false)
      setForm(EMPTY_FORM)
      setEditingId('')
      setNotice(editingId ? 'Inventory item updated.' : 'Inventory item added.')
      if (page !== 1) setPage(1)
      else setRefreshKey((current) => current + 1)
    } catch (saveError) { setError(saveError.message || 'Could not save the inventory item.') }
    finally { setBusy(false) }
  }

  async function removeItem(item) {
    if (!window.confirm(`Delete ${item.name} from office inventory?`)) return
    setError('')
    setNotice('')
    try {
      await deleteInventoryItem(item.id)
      setNotice(`${item.name} was deleted.`)
      setRefreshKey((current) => current + 1)
    } catch (deleteError) { setError(deleteError.message || 'Could not delete the inventory item.') }
  }

  async function showForecast(item) {
    const requestId = ++forecastRequestId.current
    setForecastTarget(item)
    setForecastResult(null)
    setForecastError('')
    setForecastLoading(true)
    try {
      const result = await getInventoryForecast(item.id)
      if (requestId === forecastRequestId.current) setForecastResult(result)
    } catch (forecastLoadError) {
      if (requestId === forecastRequestId.current) setForecastError(forecastLoadError.message || 'Could not generate this forecast.')
    } finally { if (requestId === forecastRequestId.current) setForecastLoading(false) }
  }

  function updateField(event) {
    const { name, value } = event.target
    setForm((current) => ({ ...current, [name]: value }))
  }

  return <section className="main-panel inventory-page">
    <main className="dashboard-content">
      <div className="page-heading inventory-heading">
        <div><span className="eyebrow">{isAdmin ? 'ADMINISTRATION' : user?.department?.name?.toUpperCase()}</span><h1>Inventory</h1><p>Check available products, record stock movements, and review transaction history.</p></div>
        {isAdmin && <button className="button button-primary" type="button" onClick={startCreate}>Add inventory item</button>}
      </div>

      <div className="inventory-summary" aria-label="Inventory summary">
        <article className="panel-card"><span>Total items</span><strong>{summary.totalItems}</strong><small>Tracked office supplies</small></article>
        <article className="panel-card inventory-summary-warning"><span>Running low</span><strong>{summary.lowStockItems}</strong><small>At or below reorder level</small></article>
        <article className="panel-card inventory-summary-critical"><span>Out of stock</span><strong>{summary.outOfStockItems}</strong><small>Needs replenishment</small></article>
      </div>

      {notice && <p className="form-success inventory-message" role="status">{notice}</p>}
      {error && <p className="form-error inventory-message" role="alert">{error}</p>}

      {isFormOpen && isAdmin && <section className="panel-card inventory-form-card">
        <div className="section-heading"><div><h2>{editingId ? 'Edit product details' : 'Add a product'}</h2><p>Set the product details and choose which departments handle purchases and sales.</p></div><button className="text-button" type="button" onClick={() => setIsFormOpen(false)}>Close form</button></div>
        {!editingId && <div className="inventory-form-tools">
          <div><strong>Quick start</strong><span>Choose a common product type or copy details from a product you already track.</span><div className="inventory-quick-actions">{ITEM_PRESETS.map((preset) => <button className="button button-secondary" type="button" key={preset.label} onClick={() => applyItemPreset(preset)}>{preset.label}</button>)}</div></div>
          <label>Copy setup from a product<select defaultValue="" onChange={(event) => { copyItemDetails(event.target.value); event.target.value = '' }}><option value="">Choose product…</option>{items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        </div>}
        <form className="inventory-form" onSubmit={saveItem}>
          <label>Product name<input name="name" value={form.name} onChange={updateField} required minLength="2" maxLength="120" placeholder="For example, A4 printer paper" /></label>
          <label>Category<input name="category" list="inventory-categories" value={form.category} onChange={updateField} required minLength="2" maxLength="80" placeholder="Choose or type a category" /><datalist id="inventory-categories">{[...new Set([...categories, ...ITEM_PRESETS.map((preset) => preset.values.category)])].map((value) => <option key={value} value={value} />)}</datalist></label>
          <label>SKU or product code <span className="inventory-optional">Optional</span><input name="sku" value={form.sku} onChange={updateField} maxLength="40" placeholder="Scan or enter a code" /></label>
          <label>{editingId ? 'Current stock (managed by transactions)' : 'Starting stock'}<input name="quantity" type="number" min="0" max="1000000" step="1" value={form.quantity} onChange={updateField} required disabled={Boolean(editingId)} /></label>
          {!editingId && <label>Purchase price per product (INR)<input name="openingUnitPrice" type="number" min="0" max="1000000000" step="0.01" value={form.openingUnitPrice} onChange={updateField} required placeholder="0.00" /></label>}
          {!editingId && <div className="inventory-total-preview"><span>Server-calculated opening value</span><strong>{openingTotalPreview === null ? 'Enter quantity and price' : formatInventoryMoney(openingTotalPreview)}</strong><small>Starting stock × purchase price per product</small></div>}
          <label>Low stock alert at<input name="reorderLevel" type="number" min="0" max="1000000" step="1" value={form.reorderLevel} onChange={updateField} required /></label>
          <label>Count products in<input name="unit" value={form.unit} onChange={updateField} required maxLength="30" placeholder="pieces, boxes, kilograms" /></label>
          <label>Storage location <span className="inventory-optional">Optional</span><input name="location" value={form.location} onChange={updateField} maxLength="120" placeholder="Warehouse, shelf, or room" /></label>
          <label>Usual supplier <span className="inventory-optional">Optional</span><input name="supplier" list="inventory-suppliers" value={form.supplier} onChange={updateField} maxLength="120" placeholder="Supplier name" /><datalist id="inventory-suppliers">{[...new Set(items.map((item) => item.supplier).filter(Boolean))].map((value) => <option key={value} value={value} />)}</datalist></label>
          <label>Purchasing department<select name="purchaseDepartmentId" value={form.purchaseDepartmentId} onChange={updateField} required><option value="">Choose department</option>{departments.filter((department) => /purchas/i.test(department.name)).map((department) => <option key={department._id} value={department._id}>{department.name}</option>)}</select></label>
          <label>Sales department<select name="salesDepartmentId" value={form.salesDepartmentId} onChange={updateField} required><option value="">Choose department</option>{departments.filter((department) => /sales?/i.test(department.name)).map((department) => <option key={department._id} value={department._id}>{department.name}</option>)}</select></label>
          <label className="inventory-description-field">Product notes <span className="inventory-optional">Optional</span><textarea name="description" value={form.description} onChange={updateField} maxLength="1000" rows="3" placeholder="Size, color, or other details to help identify this product" /></label>
          <label className="inventory-remember"><input type="checkbox" checked={rememberItemDefaults} onChange={(event) => setRememberItemDefaults(event.target.checked)} /> Remember category, unit, supplier, location, and department choices on this device</label>
          <div className="inventory-form-actions"><button className="button button-primary" type="submit" disabled={busy}>{busy ? 'Saving…' : editingId ? 'Save product details' : 'Add product'}</button></div>
        </form>
      </section>}

      <section className="panel-card inventory-list-card">
        <div className="section-heading"><div><h2>Product stock</h2><p>{pagination?.totalItems ?? items.length} inventory records</p></div><button className="text-button" type="button" onClick={() => setRefreshKey((current) => current + 1)}>Refresh</button></div>
        <div className="inventory-filters">
          <label className="inventory-search">Search inventory<input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1) }} placeholder="Item, SKU, supplier, location…" /></label>
          <label>Category<select value={category} onChange={(event) => { setCategory(event.target.value); setPage(1) }}><option value="">All categories</option>{categories.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
          <label>Availability<select value={status} onChange={(event) => { setStatus(event.target.value); setPage(1) }}><option value="all">All stock</option><option value="in-stock">In stock</option><option value="low-stock">Running low</option><option value="out-of-stock">Out of stock</option></select></label>
        </div>
        {isLoading ? <p className="user-table-state">Loading inventory…</p> : items.length === 0 ? <p className="user-table-state">No inventory items match these filters. Ask an administrator to assign products to your department.</p> : <div className="inventory-table-wrap"><table className="inventory-table"><thead><tr><th>Item</th><th>Category / SKU</th><th>Available</th><th>Reorder at</th><th>Location</th><th>Supplier</th><th>Status</th><th>Actions</th></tr></thead><tbody>{items.map((item) => <tr key={item.id}>
          <td data-label="Item"><strong>{item.name}</strong>{item.description && <small>{item.description}</small>}</td>
          <td data-label="Category / SKU">{item.category}<small>{item.sku || 'No SKU'}</small></td>
          <td data-label="Available"><strong>{item.quantity}</strong> {item.unit}</td>
          <td data-label="Reorder at">{item.reorderLevel} {item.unit}</td>
          <td data-label="Location">{item.location || '—'}</td>
          <td data-label="Supplier">{item.supplier || '—'}</td>
          <td data-label="Status"><span className={`inventory-stock-badge status-${item.stockStatus}`}>{item.stockStatus === 'out-of-stock' ? 'Out of stock' : item.stockStatus === 'low-stock' ? 'Running low' : 'Available'}</span></td>
          <td data-label="Actions"><div className="inventory-actions">{isAdmin && <><button className="text-button" type="button" onClick={() => showForecast(item)}>Demand forecast</button><button className="text-button" type="button" onClick={() => startEdit(item)}>Edit</button><button className="text-button inventory-delete" type="button" onClick={() => removeItem(item)}>Delete</button></>}<button className="text-button" type="button" onClick={() => startTransaction(item)}>Record movement</button></div></td>
        </tr>)}</tbody></table></div>}
        <Pagination pagination={pagination} onPageChange={setPage} disabled={isLoading} />
      </section>
      {forecastTarget && isAdmin && <section className="panel-card inventory-forecast-panel" aria-live="polite">
        <div className="section-heading"><div><span className="eyebrow">EXPERIMENTAL FORECAST</span><h2>Demand forecast · {forecastTarget.name}</h2><p>{forecastTarget.sku || 'No SKU'} · Estimates from the previous 90 complete days of sales.</p></div><button className="text-button" type="button" onClick={() => { forecastRequestId.current += 1; setForecastTarget(null); setForecastResult(null); setForecastError(''); setForecastLoading(false) }}>Close</button></div>
        {forecastLoading && <p className="user-table-state">Loading Chronos-2 forecast…</p>}
        {forecastError && <p className="form-error" role="alert">{forecastError}</p>}
        {forecastResult && <>
          <div className="inventory-forecast-overview"><span>Current stock<strong>{forecastResult.product.currentStock} {forecastResult.product.unit}</strong></span><span>Reorder level<strong>{forecastResult.product.reorderLevel} {forecastResult.product.unit}</strong></span><span>90-day sales<strong>{forecastResult.history.totalDemand} {forecastResult.product.unit}</strong></span><span>Model<strong>{forecastResult.model.name}</strong></span></div>
          <div className="inventory-forecast-summaries">{[['Next 7 days', forecastResult.forecast.next7Days], ['Next 30 days', forecastResult.forecast.next30Days]].map(([label, horizon]) => <article className="panel-card" key={label}><span>{label} · median estimate</span><strong>{Number(horizon.predictedDemand).toLocaleString(undefined, { maximumFractionDigits: 2 })} {forecastResult.product.unit}</strong><small>Approximate daily-quantile sums: P10 {Number(horizon.p10).toLocaleString(undefined, { maximumFractionDigits: 2 })} · P90 {Number(horizon.p90).toLocaleString(undefined, { maximumFractionDigits: 2 })}</small></article>)}</div>
          <DemandBars title="Historical daily demand · 90 days" values={forecastResult.historicalDaily} />
          <DemandBars title="Daily forecast · 30 days" values={forecastResult.forecast.next30Days.daily} range />
          <p className="inventory-forecast-note">AI-generated estimates based on recorded sales; actual demand may differ. P10–P90 represents forecast uncertainty, not guaranteed minimum or maximum sales. Horizon ranges are approximate sums of daily quantiles.</p>
          <small>Generated {new Date(forecastResult.generatedAt).toLocaleString()}</small>
        </>}
      </section>}
      {transactionTarget && <section className="panel-card inventory-form-card"><div className="section-heading"><div><h2>{transactionForm.type === 'purchase' ? 'Receive a purchase' : 'Record a sale'} · {transactionTarget.name}</h2><p>Stock updates when you save. Saved movements cannot be edited or deleted.</p></div><button className="text-button" type="button" onClick={() => setTransactionTarget(null)}>Close form</button></div><form className="inventory-form" onSubmit={saveTransaction}>
        {isAdmin && <label>Movement<select value={transactionForm.type} onChange={(event) => {
          const type = event.target.value
          const saved = rememberTransactionDefaults ? preferences.transactionDefaults?.[type] || {} : {}
          setTransactionForm((current) => ({ ...current, type, unitPrice: '', counterparty: '', reference: '', notes: '', ...saved }))
        }}><option value="purchase">Purchase — add stock</option><option value="sale">Sale — reduce stock</option></select></label>}
        <label>How many {transactionTarget.unit}?<input type="number" min="1" max="1000000" step="1" required value={transactionForm.quantity} onChange={(event) => setTransactionForm((current) => ({ ...current, quantity: event.target.value }))} /></label>
        <div className="inventory-quantity-shortcuts"><span>Quick quantity</span>{[1, 5, 10].map((quantity) => <button type="button" className="button button-secondary" key={quantity} onClick={() => setTransactionForm((current) => ({ ...current, quantity }))}>{quantity}</button>)}</div>
        <label>{transactionForm.type === 'purchase' ? 'Purchase price per product (INR)' : 'Selling price per product (INR)'}<input type="number" min="0" step="0.01" required value={transactionForm.unitPrice} onChange={(event) => setTransactionForm((current) => ({ ...current, unitPrice: event.target.value }))} /></label>
        <div className="inventory-total-preview"><span>Server-calculated transaction value</span><strong>{movementTotalPreview === null ? 'Enter quantity and price' : formatInventoryMoney(movementTotalPreview)}</strong><small>Quantity × price per product</small></div>
        <label>{transactionForm.type === 'purchase' ? 'Supplier name' : 'Customer name'}<input required maxLength="120" value={transactionForm.counterparty} onChange={(event) => setTransactionForm((current) => ({ ...current, counterparty: event.target.value }))} placeholder={transactionForm.type === 'purchase' ? 'Who supplied these products?' : 'Who bought these products?'} /></label><label>Invoice or order number <span className="inventory-optional">Optional · generated if blank</span><input maxLength="80" value={transactionForm.reference} onChange={(event) => setTransactionForm((current) => ({ ...current, reference: event.target.value }))} /></label><label>Transaction notes <span className="inventory-optional">Optional</span><input maxLength="500" value={transactionForm.notes} onChange={(event) => setTransactionForm((current) => ({ ...current, notes: event.target.value }))} /></label>
        <label className="inventory-remember"><input type="checkbox" checked={rememberTransactionDefaults} onChange={(event) => setRememberTransactionDefaults(event.target.checked)} /> Remember price and {transactionForm.type === 'purchase' ? 'supplier' : 'customer'} details on this device</label>
        <div className="inventory-form-actions"><button className="button button-primary" disabled={busy}>{busy ? 'Saving…' : transactionForm.type === 'purchase' ? 'Save purchase and add stock' : 'Save sale and reduce stock'}</button></div>
      </form></section>}
      <section className="panel-card inventory-list-card"><div className="section-heading"><div><h2>Transaction history</h2><p>Permanent stock movement record</p></div></div>{transactions.length ? <div className="inventory-table-wrap"><table className="inventory-table"><thead><tr><th>Date</th><th>Item</th><th>Department</th><th>Type</th><th>Quantity</th><th>Unit price</th><th>Total amount</th><th>Supplier / customer</th><th>Reference</th><th>Notes</th><th>Recorded by</th></tr></thead><tbody>{transactions.map((entry) => <tr key={entry._id}><td>{new Date(entry.createdAt).toLocaleString()}</td><td>{entry.inventoryItem?.name || 'Deleted item'}</td><td>{entry.department?.name || '—'}</td><td>{entry.type}</td><td>{entry.quantity}</td><td>{formatInventoryMoney(entry.unitPrice)}</td><td>{formatInventoryMoney(entry.totalAmount ?? Number((entry.quantity * entry.unitPrice).toFixed(2)))}</td><td>{entry.counterparty || '—'}</td><td>{entry.reference || '—'}</td><td>{entry.notes || '—'}</td><td>{entry.createdBy?.name || '—'}</td></tr>)}</tbody></table></div> : <p className="user-table-state">No inventory transactions recorded.</p>}<Pagination pagination={transactionPagination} onPageChange={setTransactionPage} /></section>
    </main>
    <Footer />
  </section>
}
