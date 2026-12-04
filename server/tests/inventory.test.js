import test from 'node:test'
import assert from 'node:assert/strict'
import { validateInventoryItem, validateInventoryTransaction } from '../controllers/inventoryController.js'

const validItem = {
  name: 'Printer paper', category: 'Stationery', sku: 'paper-a4',
  quantity: 12, openingUnitPrice: 2.5, reorderLevel: 4, unit: 'reams', location: 'Supply room',
  supplier: 'Office Supply Co', description: 'A4 copy paper', purchaseDepartmentId: '64b000000000000000000001', salesDepartmentId: '64b000000000000000000002',
}

test('inventory validation trims labels, normalizes SKU, and accepts zero quantity', () => {
  const result = validateInventoryItem({ ...validItem, name: ' Printer paper ', sku: ' paper-a4 ', quantity: 0 })
  assert.deepEqual(result.issues, [])
  assert.equal(result.item.name, 'Printer paper')
  assert.equal(result.item.sku, 'PAPER-A4')
  assert.equal(result.item.quantity, 0)
})

test('inventory validation rejects invalid thresholds and oversized fields', () => {
  const result = validateInventoryItem({ ...validItem, quantity: -1, reorderLevel: 1.5, location: 'x'.repeat(121) })
  assert.match(result.issues.join(' '), /quantity must be a whole number/i)
  assert.match(result.issues.join(' '), /reorder level must be a whole number/i)
  assert.match(result.issues.join(' '), /exceeds the allowed length/i)
})

test('inventory movements require a valid type, quantity, and purchase cost', () => {
  assert.deepEqual(validateInventoryTransaction({ type: 'purchase', quantity: 7, unitPrice: 12.5, counterparty: 'Supplier' }).issues, [])
  assert.deepEqual(validateInventoryTransaction({ type: 'sale', quantity: 2, unitPrice: 20, counterparty: 'Customer' }).issues, [])
  assert.match(validateInventoryTransaction({ type: 'sale', quantity: 0 }).issues.join(' '), /quantity must be a whole number/i)
  assert.match(validateInventoryTransaction({ type: 'purchase', quantity: 2, unitPrice: -1 }).issues.join(' '), /valid unit price/i)
  assert.match(validateInventoryTransaction({ type: 'sale', quantity: 2, unitPrice: 20 }).issues.join(' '), /supplier or customer name/i)
})
