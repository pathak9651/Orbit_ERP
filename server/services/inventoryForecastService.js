
import mongoose from 'mongoose'
import InventoryItem from '../models/inventoryItem.js'
import InventoryTransaction from '../models/inventoryTransaction.js'

const HISTORY_DAYS = 90
// A low activity threshold screens nearly empty series; it is a configurable
// heuristic, not a validated Chronos quality guarantee.
const MIN_DAYS_WITH_SALES = Number(process.env.INVENTORY_FORECAST_MIN_SALES_DAYS || 5)
const DAY_MS = 24 * 60 * 60 * 1000
const FORECAST_TIME_ZONE = process.env.FORECAST_TIMEZONE || 'Asia/Kolkata'

function dateKeyInZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date)
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${values.year}-${values.month}-${values.day}`
}

function zonedDayStartUtc(dateKey, timeZone) {
  // Find the first instant belonging to the local date. A binary search over
  // the surrounding 72 hours handles UTC offsets and DST midnight changes.
  const [year, month, day] = dateKey.split('-').map(Number)
  let low = Date.UTC(year, month - 1, day) - 36 * 60 * 60 * 1000
  let high = Date.UTC(year, month - 1, day) + 36 * 60 * 60 * 1000
  while (high - low > 1000) {
    const middle = Math.floor((low + high) / 2)
    if (dateKeyInZone(new Date(middle), timeZone) < dateKey) low = middle
    else high = middle
  }
  return new Date(high)
}

export class ForecastDataError extends Error {
  constructor(message, status = 422, code = 'INSUFFICIENT_HISTORY') {
    super(message)
    this.name = 'ForecastDataError'
    this.status = status
    this.code = code
  }
}

/**
 * Prepare a regular daily demand series from existing sale transactions.
 * Aggregation uses the configured reporting timezone. A configured coverage
 * date is required because missing ledger rows cannot otherwise be assumed
 * to mean zero sales for legacy history.
 */
export async function buildInventoryDemandHistory(inventoryItemId) {
  if (!mongoose.isValidObjectId(inventoryItemId)) {
    throw new ForecastDataError(
      'Invalid inventory item ID.',
      400,
      'INVALID_ITEM_ID'
    )
  }

  const item = await InventoryItem.findById(inventoryItemId)
    .select('name sku quantity reorderLevel unit createdAt')
    .lean()

  if (!item) {
    throw new ForecastDataError(
      'Inventory item not found.',
      404,
      'ITEM_NOT_FOUND'
    )
  }

  const todayKey = dateKeyInZone(new Date(), FORECAST_TIME_ZONE)
  const endDay = new Date(`${todayKey}T00:00:00Z`)
  endDay.setUTCDate(endDay.getUTCDate() - 1)
  const endDateKey = endDay.toISOString().slice(0, 10)
  const startDay = new Date(`${endDateKey}T00:00:00Z`)
  startDay.setUTCDate(startDay.getUTCDate() - (HISTORY_DAYS - 1))
  const startDateKey = startDay.toISOString().slice(0, 10)
  const start = zonedDayStartUtc(startDateKey, FORECAST_TIME_ZONE)
  const end = zonedDayStartUtc(todayKey, FORECAST_TIME_ZONE)

  const coverageStart = process.env.INVENTORY_SALES_LEDGER_COMPLETE_FROM
  const parsedCoverageDate = /^\d{4}-\d{2}-\d{2}$/.test(coverageStart || '') ? new Date(`${coverageStart}T00:00:00Z`) : null
  const validCoverageDate = Boolean(parsedCoverageDate && !Number.isNaN(parsedCoverageDate.getTime()) && parsedCoverageDate.toISOString().slice(0, 10) === coverageStart)
  if (!validCoverageDate || coverageStart > startDateKey) {
    throw new ForecastDataError(
      'Reliable sales ledger coverage does not include the full 90-day forecast history. Configure INVENTORY_SALES_LEDGER_COMPLETE_FROM only after verifying ledger completeness.',
      422,
      'LEDGER_COVERAGE_UNCONFIRMED'
    )
  }

  // Never manufacture historical zero-demand days before item creation.
  if (dateKeyInZone(new Date(item.createdAt), FORECAST_TIME_ZONE) > startDateKey) {
    const availableDays = Math.max(
      0,
      Math.floor((end.getTime() - new Date(item.createdAt).getTime()) / DAY_MS)
    )

    throw new ForecastDataError(
      `This product has only ${availableDays} days of history. A complete 90-day history is required.`,
      422,
      'PRODUCT_HISTORY_TOO_SHORT'
    )
  }

  const sales = await InventoryTransaction.aggregate([
    {
      $match: {
        inventoryItem: item._id,
        type: 'sale',
        createdAt: {
          $gte: start,
          $lt: end
        }
      }
    },
    {
      $addFields: {
        _validForecastQuantity: {
          $cond: [
            { $isNumber: '$quantity' },
            { $and: [
              { $gte: ['$quantity', 1] },
              { $lte: ['$quantity', 1000000] },
              { $eq: [{ $mod: ['$quantity', 1] }, 0] }
            ] },
            false
          ]
        }
      }
    },
    {
      $group: {
        _id: {
          $dateToString: {
            format: '%Y-%m-%d',
            date: '$createdAt',
            timezone: FORECAST_TIME_ZONE
          }
        },
        demand: { $sum: { $cond: ['$_validForecastQuantity', '$quantity', 0] } },
        transactionCount: { $sum: 1 },
        invalidTransactionCount: { $sum: { $cond: ['$_validForecastQuantity', 0, 1] } }
      }
    },
    { $sort: { _id: 1 } }
  ])

  if (sales.some((record) => record.invalidTransactionCount > 0)) {
    throw new ForecastDataError(
      'Sales history contains invalid transaction quantities and cannot be forecast safely.',
      422,
      'INVALID_SALES_HISTORY'
    )
  }

  const salesByDate = new Map(
    sales.map((record) => [
      record._id,
      {
        demand: record.demand,
        transactionCount: record.transactionCount
      }
    ])
  )

  const history = []

  for (let offset = 0; offset < HISTORY_DAYS; offset += 1) {
    const date = new Date(`${startDateKey}T00:00:00Z`)
    date.setUTCDate(date.getUTCDate() + offset)

    const dateKey = date.toISOString().slice(0, 10)
    const record = salesByDate.get(dateKey)

    history.push({
      date: dateKey,
      demand: record?.demand ?? 0,
      transactionCount: record?.transactionCount ?? 0
    })
  }

  const daysWithSales = history.filter((day) => day.demand > 0).length

  if (daysWithSales < MIN_DAYS_WITH_SALES) {
    throw new ForecastDataError(
      `Only ${daysWithSales} days contain recorded sales. At least ${MIN_DAYS_WITH_SALES} sale days are required for this initial forecasting version.`,
      422,
      'INSUFFICIENT_SALES_ACTIVITY'
    )
  }

  return {
    product: {
      id: String(item._id),
      name: item.name,
      sku: item.sku,
      currentStock: item.quantity,
      reorderLevel: item.reorderLevel,
      unit: item.unit
    },
    history,
    metadata: {
      historyDays: HISTORY_DAYS,
      daysWithSales,
      totalDemand: history.reduce((sum, day) => sum + day.demand, 0),
      startDate: history[0].date,
      endDate: history[history.length - 1].date,
      timezone: FORECAST_TIME_ZONE
    }
  }
}
