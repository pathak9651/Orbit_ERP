import InventoryItem from '../models/inventoryItem.js'
import InventoryTransaction from '../models/inventoryTransaction.js'
import Department from '../models/department.js'
import mongoose from 'mongoose'
import Notification from '../models/notification.js'
import User from '../models/user.js'
import { recordAuditEvent } from '../services/audit.js'
import { getPaginationOptions, paginateQuery } from '../utils/pagination.js'

const INVENTORY_STATUSES = new Set(['all', 'in-stock', 'low-stock', 'out-of-stock'])

/** Validates monetary inputs and calculates a line total using server-side rules. */
export function calculateInventoryTotal(quantity, unitPrice) {
  const issues = []
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 1000000) issues.push('Quantity must be a whole number from 0 to 1,000,000.')
  if (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > 1000000000 || Math.round(unitPrice * 100) !== unitPrice * 100) issues.push('Unit price must be from 0 to 1,000,000,000 with no more than two decimal places.')
  const totalAmount = issues.length ? null : Math.round(quantity * unitPrice * 100) / 100
  if (totalAmount !== null && !Number.isFinite(totalAmount)) issues.push('The calculated total is outside the supported range.')
  return { totalAmount, issues }
}

/** Calculates a server-authoritative preview; stock writes always recalculate independently. */
export function previewInventoryTotal(req, res) {
  const result = calculateInventoryTotal(req.body?.quantity, req.body?.unitPrice)
  if (result.issues.length) return res.status(400).json({ message: result.issues.join(' ') })
  return res.json({ totalAmount: result.totalAmount, currency: 'INR' })
}

/** Trims and validates inventory fields shared by item creation and edits. */
export function validateInventoryItem(source = {}) {
  const item = {
    name: typeof source.name === 'string' ? source.name.trim() : '',
    category: typeof source.category === 'string' ? source.category.trim() : '',
    sku: typeof source.sku === 'string' ? source.sku.trim().toUpperCase() : '',
    quantity: source.quantity,
    openingUnitPrice: source.openingUnitPrice,
    reorderLevel: source.reorderLevel,
    unit: typeof source.unit === 'string' ? source.unit.trim() : '',
    location: typeof source.location === 'string' ? source.location.trim() : '',
    supplier: typeof source.supplier === 'string' ? source.supplier.trim() : '',
    description: typeof source.description === 'string' ? source.description.trim() : '',
    purchaseDepartmentId: typeof source.purchaseDepartmentId === 'string' ? source.purchaseDepartmentId.trim() : '',
    salesDepartmentId: typeof source.salesDepartmentId === 'string' ? source.salesDepartmentId.trim() : '',
  }
  const issues = []
  if (item.name.length < 2 || item.name.length > 120) issues.push('Item name must be between 2 and 120 characters.')
  if (item.category.length < 2 || item.category.length > 80) issues.push('Category must be between 2 and 80 characters.')
  if (item.sku.length > 40) issues.push('SKU must be 40 characters or fewer.')
  for (const [label, value] of [['Quantity', item.quantity], ['Reorder level', item.reorderLevel]]) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1000000) issues.push(`${label} must be a whole number from 0 to 1,000,000.`)
  }
  issues.push(...calculateInventoryTotal(0, item.openingUnitPrice).issues.filter((message) => message.startsWith('Unit price')))
  if (item.unit.length < 1 || item.unit.length > 30) issues.push('Unit must be between 1 and 30 characters.')
  if (item.location.length > 120 || item.supplier.length > 120 || item.description.length > 1000) issues.push('Location, supplier, or description exceeds the allowed length.')
  if (!/^[a-f\d]{24}$/i.test(item.purchaseDepartmentId) || !/^[a-f\d]{24}$/i.test(item.salesDepartmentId)) issues.push('Choose valid Purchasing and Sales departments for this inventory.')
  return { item, issues }
}

export function validateInventoryTransaction(source = {}) {
  const issues = []
  const { type, quantity, unitPrice } = source
  if (!['purchase', 'sale'].includes(type)) issues.push('Choose purchase or sale as the transaction type.')
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000000) issues.push('Quantity must be a whole number from 1 to 1,000,000.')
  issues.push(...calculateInventoryTotal(0, unitPrice).issues.filter((message) => message.startsWith('Unit price')).map((message) => message.replace('Unit price', 'Enter a valid unit price')))
  if (typeof source.counterparty !== 'string' || source.counterparty.trim().length < 1 || source.counterparty.trim().length > 120) issues.push('Enter the supplier or customer name.')
  for (const [field, label, max] of [['reference', 'Reference', 80], ['notes', 'Notes', 500]]) {
    if (source[field] !== undefined && (typeof source[field] !== 'string' || source[field].trim().length > max)) issues.push(`${label} exceeds the allowed length.`)
  }
  return { issues }
}

/** Notifies administrators when an item first reaches or drops below its reorder level. */
async function notifyIfStockIsLow(req, item, wasLow) {
  const isLow = item.quantity <= item.reorderLevel
  if (!isLow || wasLow) return
  const admins = await User.find({ role: 'admin', isVerified: true }).select('_id').lean()
  if (!admins.length) return
  try {
    await Notification.insertMany(admins.map(({ _id }) => ({
      recipient: _id,
      actor: req.user._id,
      actorName: req.user.name,
      type: 'inventory',
      title: item.quantity === 0 ? 'Inventory item out of stock' : 'Inventory stock running low',
      message: `${item.name} has ${item.quantity} ${item.unit} remaining; reorder level is ${item.reorderLevel}.`,
      page: 'inventory',
      entityId: String(item._id),
    })), { ordered: false })
  } catch (error) { console.error('Could not create inventory stock notification:', error.message) }
}

/** Lists searchable inventory records with stock status and server-side pagination. */
export async function listInventory(req, res, next) {
  try {
    const admin = req.user.role === 'admin'
    const departmentId = req.user.department?._id || req.user.department
    const scope = admin ? {} : { $or: [{ purchaseDepartment: departmentId }, { salesDepartment: departmentId }] }
    if (!admin && !departmentId) return res.status(403).json({ message: 'Inventory access requires an assigned department.' })
    const filter = { ...scope }
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : ''
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : ''
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : 'all'
    if (!INVENTORY_STATUSES.has(status)) return res.status(400).json({ message: 'Choose a valid inventory status filter.' })
    if (search) {
      const safeSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const searchFilter = { $or: ['name', 'category', 'sku', 'location', 'supplier'].map((field) => ({ [field]: new RegExp(safeSearch, 'i') })) }
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, searchFilter]
        delete filter.$or
      } else Object.assign(filter, searchFilter)
    }
    if (category) filter.category = category
    if (status === 'out-of-stock') filter.quantity = 0
    if (status === 'low-stock') filter.$expr = { $and: [{ $gt: ['$quantity', 0] }, { $lte: ['$quantity', '$reorderLevel'] }] }
    if (status === 'in-stock') filter.$expr = { $gt: ['$quantity', '$reorderLevel'] }

    const paginationOptions = getPaginationOptions(req.query)
    const results = await paginateQuery(InventoryItem.find(filter).populate('purchaseDepartment', 'name').populate('salesDepartment', 'name').sort({ category: 1, name: 1 }).lean(), InventoryItem.countDocuments(filter), paginationOptions)
    const [totalItems, lowStockItems, outOfStockItems, categories] = await Promise.all([
      InventoryItem.countDocuments(scope),
      InventoryItem.countDocuments({ ...scope, $expr: { $and: [{ $gt: ['$quantity', 0] }, { $lte: ['$quantity', '$reorderLevel'] }] } }),
      InventoryItem.countDocuments({ ...scope, quantity: 0 }),
      InventoryItem.distinct('category', scope),
    ])
    return res.json({ items: results.items.map((item) => ({ ...item, id: String(item._id), stockStatus: item.quantity === 0 ? 'out-of-stock' : item.quantity <= item.reorderLevel ? 'low-stock' : 'in-stock' })), pagination: results.pagination, summary: { totalItems, lowStockItems, outOfStockItems }, categories: categories.sort((a, b) => a.localeCompare(b)), departments: admin ? await Department.find().select('name').sort({ name: 1 }).lean() : [] })
  } catch (error) { return next(error) }
}

/** Creates an office stock item, checks its initial reorder status, and records the admin action. */
export async function createInventoryItem(req, res, next) {
  const { item, issues } = validateInventoryItem(req.body)
  if (issues.length) return res.status(400).json({ message: issues.join(' ') })
  try {
    const departments = await Department.find({ _id: { $in: [item.purchaseDepartmentId, item.salesDepartmentId] } }).select('name').lean()
    if (departments.length !== new Set([item.purchaseDepartmentId, item.salesDepartmentId]).size || !departments.some((department) => String(department._id) === item.purchaseDepartmentId && /purchas/i.test(department.name)) || !departments.some((department) => String(department._id) === item.salesDepartmentId && /sales?/i.test(department.name))) return res.status(400).json({ message: 'Choose existing Purchasing and Sales departments.' })
    const record = await InventoryItem.create({ ...item, purchaseDepartment: item.purchaseDepartmentId, salesDepartment: item.salesDepartmentId, createdBy: req.user._id, updatedBy: req.user._id })
    if (record.quantity > 0) {
      const openingAmount = calculateInventoryTotal(record.quantity, item.openingUnitPrice).totalAmount
      try { await InventoryTransaction.create({ inventoryItem: record._id, department: record.purchaseDepartment, type: 'opening', quantity: record.quantity, unitPrice: item.openingUnitPrice, totalAmount: openingAmount, counterparty: item.supplier || 'Opening stock', reference: `OPEN-${record._id}`, createdBy: req.user._id, notes: 'Initial stock at item creation.' }) }
      catch (error) { await InventoryItem.findByIdAndDelete(record._id); throw error }
    }
    await notifyIfStockIsLow(req, record, false)
    await recordAuditEvent(req, { eventType: 'inventory_item_created', details: { inventoryItemId: String(record._id), quantity: record.quantity, reorderLevel: record.reorderLevel } })
    return res.status(201).json({ item: { ...record.toObject(), id: String(record._id), stockStatus: record.quantity === 0 ? 'out-of-stock' : record.quantity <= record.reorderLevel ? 'low-stock' : 'in-stock' } })
  } catch (error) { return next(error) }
}

/** Updates stock details and notifies administrators only when stock newly crosses its threshold. */
export async function updateInventoryItem(req, res, next) {
  const { item, issues } = validateInventoryItem(req.body)
  if (issues.length) return res.status(400).json({ message: issues.join(' ') })
  try {
    const record = await InventoryItem.findById(req.params.id)
    if (!record) return res.status(404).json({ message: 'Inventory item not found.' })
    if (item.quantity !== record.quantity) return res.status(400).json({ message: 'Stock levels can only change through a recorded inventory transaction.' })
    const wasLow = record.quantity <= record.reorderLevel
    const departments = await Department.find({ _id: { $in: [item.purchaseDepartmentId, item.salesDepartmentId] } }).select('name').lean()
    if (departments.length !== new Set([item.purchaseDepartmentId, item.salesDepartmentId]).size || !departments.some((department) => String(department._id) === item.purchaseDepartmentId && /purchas/i.test(department.name)) || !departments.some((department) => String(department._id) === item.salesDepartmentId && /sales?/i.test(department.name))) return res.status(400).json({ message: 'Choose existing Purchasing and Sales departments.' })
    record.set({ ...item, purchaseDepartment: item.purchaseDepartmentId, salesDepartment: item.salesDepartmentId, updatedBy: req.user._id })
    await record.save()
    await notifyIfStockIsLow(req, record, wasLow)
    await recordAuditEvent(req, { eventType: 'inventory_item_updated', details: { inventoryItemId: String(record._id), quantity: record.quantity, reorderLevel: record.reorderLevel } })
    return res.json({ item: { ...record.toObject(), id: String(record._id), stockStatus: record.quantity === 0 ? 'out-of-stock' : record.quantity <= record.reorderLevel ? 'low-stock' : 'in-stock' } })
  } catch (error) { return next(error) }
}

/** Applies a purchase or sale atomically and writes its permanent ledger record. */
export async function createInventoryTransaction(req, res, next) {
  const { type, quantity, unitPrice, counterparty = '', reference = '', notes = '' } = req.body || {}
  const validation = validateInventoryTransaction(req.body)
  if (validation.issues.length) return res.status(400).json({ message: validation.issues.join(' ') })
  try {
    const item = await InventoryItem.findById(req.params.id).populate('purchaseDepartment', 'name').populate('salesDepartment', 'name')
    if (!item) return res.status(404).json({ message: 'Inventory item not found.' })
    const userDepartmentId = String(req.user.department?._id || req.user.department || '')
    const assignedDepartment = type === 'purchase' ? item.purchaseDepartment : item.salesDepartment
    if (req.user.role !== 'admin' && String(assignedDepartment?._id || assignedDepartment) !== userDepartmentId) return res.status(403).json({ message: `This inventory action is assigned to the ${type === 'purchase' ? 'Purchasing' : 'Sales'} department.` })
    const transactionDepartment = assignedDepartment?._id || assignedDepartment
    if (type === 'sale' && item.quantity < quantity) return res.status(409).json({ message: 'There is not enough stock for this sale.' })
    const before = item.quantity
    const stockUpdate = type === 'purchase'
      ? { $inc: { quantity }, $set: { updatedBy: req.user._id } }
      : { $inc: { quantity: -quantity }, $set: { updatedBy: req.user._id } }
    const stockCondition = type === 'sale'
      ? { _id: item._id, quantity: { $gte: quantity } }
      : { _id: item._id, quantity: { $lte: 1000000 - quantity } }
    let updatedItem
    let transaction
    const transactionId = new mongoose.Types.ObjectId()
    const amountResult = calculateInventoryTotal(quantity, unitPrice)
    if (amountResult.issues.length) return res.status(400).json({ message: amountResult.issues.join(' ') })
    const transactionDetails = { _id: transactionId, inventoryItem: item._id, department: transactionDepartment, type, quantity, unitPrice, totalAmount: amountResult.totalAmount, counterparty: counterparty.trim(), reference: reference.trim() || `${type.toUpperCase()}-${transactionId.toString().toUpperCase()}`, notes: notes.trim(), createdBy: req.user._id }
    const topology = mongoose.connection.client?.topology?.description?.type
    if (topology === 'Single') {
      // Local MongoDB defaults to standalone mode, so compensate if ledger creation fails.
      updatedItem = await InventoryItem.findOneAndUpdate(stockCondition, stockUpdate, { new: true })
      if (!updatedItem) return res.status(409).json({ message: type === 'sale' ? 'There is not enough stock for this sale.' : 'This purchase would exceed the supported inventory quantity.' })
      try { transaction = await InventoryTransaction.create(transactionDetails) }
      catch (error) {
        await InventoryItem.updateOne({ _id: item._id }, { $inc: { quantity: type === 'purchase' ? -quantity : quantity } })
        throw error
      }
    } else {
      const session = await InventoryItem.startSession()
      try {
        await session.withTransaction(async () => {
          updatedItem = await InventoryItem.findOneAndUpdate(stockCondition, stockUpdate, { new: true, session })
          if (!updatedItem) throw Object.assign(new Error(type === 'sale' ? 'There is not enough stock for this sale.' : 'This purchase would exceed the supported inventory quantity.'), { status: 409 })
          ;[transaction] = await InventoryTransaction.create([transactionDetails], { session })
        })
      } finally { await session.endSession() }
    }
    await notifyIfStockIsLow(req, updatedItem, before <= item.reorderLevel)
    await recordAuditEvent(req, { eventType: 'inventory_transaction_created', details: { inventoryItemId: String(item._id), transactionType: type, quantity } })
    return res.status(201).json({ item: { ...updatedItem.toObject(), id: String(updatedItem._id) }, transaction })
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ message: error.message })
    return next(error)
  }
}

/** Lists immutable inventory movements, scoped to the user's assigned department. */
export async function listInventoryTransactions(req, res, next) {
  try {
    const departmentId = req.user.department?._id || req.user.department
    const filter = req.user.role === 'admin' ? {} : { department: departmentId }
    if (req.user.role !== 'admin' && !departmentId) return res.status(403).json({ message: 'Inventory access requires an assigned department.' })
    if (req.query.type) filter.type = req.query.type
    if (req.query.inventoryItemId) filter.inventoryItem = req.query.inventoryItemId
    const options = getPaginationOptions(req.query)
    const result = await paginateQuery(InventoryTransaction.find(filter).populate('inventoryItem', 'name sku unit').populate('department', 'name').populate('createdBy', 'name').sort({ createdAt: -1, _id: -1 }).lean(), InventoryTransaction.countDocuments(filter), options)
    return res.json({ transactions: result.items, pagination: result.pagination })
  } catch (error) { return next(error) }
}

/** Removes an inventory record and records the affected item identifier. */
export async function deleteInventoryItem(req, res, next) {
  try {
    if (await InventoryTransaction.exists({ inventoryItem: req.params.id })) return res.status(409).json({ message: 'Items with recorded transactions cannot be deleted.' })
    const record = await InventoryItem.findByIdAndDelete(req.params.id)
    if (!record) return res.status(404).json({ message: 'Inventory item not found.' })
    await recordAuditEvent(req, { eventType: 'inventory_item_deleted', details: { inventoryItemId: String(record._id) } })
    return res.json({ message: 'Inventory item deleted.' })
  } catch (error) { return next(error) }
}
