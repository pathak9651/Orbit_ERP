import test from 'node:test'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import InventoryItem from '../models/inventoryItem.js'
import InventoryTransaction from '../models/inventoryTransaction.js'
import AuditEvent from '../models/auditEvent.js'
import { buildInventoryDemandHistory } from '../services/inventoryForecastService.js'
import { requestInventoryForecast } from '../services/mlService.js'
import { recordAuditEvent } from '../services/audit.js'

const originalCoverage = process.env.INVENTORY_SALES_LEDGER_COMPLETE_FROM

test('forecast rejects an invalid item identifier before database access', async () => {
  await assert.rejects(buildInventoryDemandHistory('not-an-object-id'), (error) => error.code === 'INVALID_ITEM_ID')
})

test('forecast reports a valid but missing product', async (t) => {
  const itemFind = mock.method(InventoryItem, 'findById', () => ({ select: () => ({ lean: async () => null }) }))
  t.after(() => itemFind.mock.restore())
  await assert.rejects(buildInventoryDemandHistory('64b000000000000000000001'), (error) => error.code === 'ITEM_NOT_FOUND' && error.status === 404)
})

test('forecast refuses history without a verified ledger coverage date', async (t) => {
  process.env.INVENTORY_SALES_LEDGER_COMPLETE_FROM = ''
  t.after(() => { if (originalCoverage === undefined) delete process.env.INVENTORY_SALES_LEDGER_COMPLETE_FROM; else process.env.INVENTORY_SALES_LEDGER_COMPLETE_FROM = originalCoverage })
  const itemFind = mock.method(InventoryItem, 'findById', () => ({ select: () => ({ lean: async () => ({ _id: '64b000000000000000000001', name: 'Item', createdAt: new Date('2020-01-01') }) }) }))
  t.after(() => itemFind.mock.restore())
  await assert.rejects(buildInventoryDemandHistory('64b000000000000000000001'), (error) => error.code === 'LEDGER_COVERAGE_UNCONFIRMED')
})

test('forecast fills missing days from verified coverage and aggregates sale records only', async (t) => {
  process.env.INVENTORY_SALES_LEDGER_COMPLETE_FROM = '2000-01-01'
  t.after(() => { if (originalCoverage === undefined) delete process.env.INVENTORY_SALES_LEDGER_COMPLETE_FROM; else process.env.INVENTORY_SALES_LEDGER_COMPLETE_FROM = originalCoverage })
  const itemFind = mock.method(InventoryItem, 'findById', () => ({ select: () => ({ lean: async () => ({ _id: '64b000000000000000000001', name: 'Item', sku: 'SKU', quantity: 10, reorderLevel: 2, unit: 'pieces', createdAt: new Date('2020-01-01') }) }) }))
  const aggregate = mock.method(InventoryTransaction, 'aggregate', async (pipeline) => {
    const match = pipeline[0].$match
    assert.equal(match.type, 'sale')
    assert.ok(match.createdAt.$gte && match.createdAt.$lt)
    const dateKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(match.createdAt.$gte)
    const first = new Date(`${dateKey}T00:00:00Z`)
    return Array.from({ length: 5 }, (_, index) => {
      const day = new Date(first)
      day.setUTCDate(day.getUTCDate() + index)
      return { _id: day.toISOString().slice(0, 10), demand: index + 1, transactionCount: 1, invalidTransactionCount: 0 }
    })
  })
  t.after(() => { itemFind.mock.restore(); aggregate.mock.restore() })
  const result = await buildInventoryDemandHistory('64b000000000000000000001')
  assert.equal(result.history.length, 90)
  assert.equal(result.history.filter((day) => day.demand === 0).length, 85)
  assert.equal(result.metadata.totalDemand, 15)
})

test('ML client distinguishes unavailable, timeout, and malformed responses', async (t) => {
  process.env.ML_SERVICE_URL = 'http://127.0.0.1:8001'
  process.env.ML_SERVICE_API_KEY = 'test-key'
  const fetchMock = mock.method(globalThis, 'fetch', async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }) })
  t.after(() => fetchMock.mock.restore())
  await assert.rejects(requestInventoryForecast({}), (error) => error.status === 504)
  fetchMock.mock.mockImplementation(async () => ({ ok: true, json: async () => ({}) }))
  await assert.rejects(requestInventoryForecast({}), (error) => error.status === 502)
  fetchMock.mock.mockImplementation(async () => { throw new Error('offline') })
  await assert.rejects(requestInventoryForecast({}), (error) => error.status === 503)
})

test('ML client accepts validated daily quantiles and approximate aggregate totals', async (t) => {
  process.env.ML_SERVICE_URL = 'http://127.0.0.1:8001'
  process.env.ML_SERVICE_API_KEY = 'test-key'
  const daily = Array.from({ length: 30 }, (_, index) => ({ date: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10), p10: 1, p50: 2, p90: 3 }))
  const result = {
    model: { name: 'Amazon Chronos-2', version: 'amazon/chronos-2' }, generatedAt: new Date().toISOString(),
    forecast: {
      next7Days: { predictedDemand: 14, p10: 7, p50: 14, p90: 21, totalsAreApproximate: true, daily: daily.slice(0, 7) },
      next30Days: { predictedDemand: 60, p10: 30, p50: 60, p90: 90, totalsAreApproximate: true, daily },
    },
  }
  const fetchMock = mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => result }))
  t.after(() => fetchMock.mock.restore())
  assert.equal((await requestInventoryForecast({})).forecast.next30Days.daily.length, 30)
})

test('forecast audit records the model and product while filtering unrelated data', async (t) => {
  const create = mock.method(AuditEvent, 'create', async (event) => event)
  t.after(() => create.mock.restore())
  await recordAuditEvent({ auth: { actorId: '64b000000000000000000002' }, ip: '127.0.0.1', get: () => 'test-agent' }, {
    eventType: 'inventory_forecast_generated',
    details: { inventoryItemId: '64b000000000000000000001', model: 'amazon/chronos-2', historyDays: 90, forecastHorizons: [7, 30], apiKey: 'must-not-be-recorded' },
  })
  const event = create.mock.calls[0].arguments[0]
  assert.equal(event.eventType, 'inventory_forecast_generated')
  assert.equal(event.details.model, 'amazon/chronos-2')
  assert.equal(Object.hasOwn(event.details, 'apiKey'), false)
})

