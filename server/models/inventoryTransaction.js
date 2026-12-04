import mongoose from 'mongoose'

// Inventory transactions are append-only records of every stock movement.
const inventoryTransactionSchema = new mongoose.Schema({
  inventoryItem: { type: mongoose.Schema.Types.ObjectId, ref: 'InventoryItem', required: true, index: true },
  department: { type: mongoose.Schema.Types.ObjectId, ref: 'Department', required: true, index: true },
  type: { type: String, enum: ['purchase', 'sale', 'opening'], required: true, index: true },
  quantity: { type: Number, required: true, min: 1, max: 1000000 },
  unitPrice: { type: Number, required: true, min: 0, max: 1000000000 },
  totalAmount: { type: Number, required: true, min: 0 },
  counterparty: { type: String, required: true, trim: true, minlength: 1, maxlength: 120 },
  reference: { type: String, required: true, trim: true, maxlength: 80 },
  notes: { type: String, trim: true, maxlength: 500, default: '' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: { createdAt: true, updatedAt: false } })

inventoryTransactionSchema.index({ createdAt: -1, _id: -1 })
// Supports per-product sale history aggregation over a bounded date interval.
inventoryTransactionSchema.index({ inventoryItem: 1, type: 1, createdAt: 1 })

export default mongoose.model('InventoryTransaction', inventoryTransactionSchema)
