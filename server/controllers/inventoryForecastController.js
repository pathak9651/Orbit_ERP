
import { buildInventoryDemandHistory } from '../services/inventoryForecastService.js'
import { requestInventoryForecast } from '../services/mlService.js'
import { recordAuditEvent } from '../services/audit.js'

export async function getInventoryForecast(req, res, next) {
  try {
    const prepared = await buildInventoryDemandHistory(req.params.id)

    const prediction = await requestInventoryForecast({
      itemId: prepared.product.id,
      history: prepared.history.map(({ date, demand }) => ({
        date,
        demand
      }))
    })

    await recordAuditEvent(req, {
      eventType: 'inventory_forecast_generated',
      details: {
        inventoryItemId: prepared.product.id,
        model: prediction.model?.version || 'amazon/chronos-2',
        historyDays: prepared.metadata.historyDays,
        forecastHorizons: [7, 30]
      }
    })

    return res.json({
      success: true,
      product: prepared.product,
      history: prepared.metadata,
      historicalDaily: prepared.history.map(({ date, demand }) => ({ date, demand })),
      forecast: prediction.forecast,
      model: prediction.model,
      generatedAt: prediction.generatedAt,
      status: 'experimental'
    })
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({
        code: error.code || 'FORECAST_ERROR',
        message: error.message
      })
    }

    return next(error)
  }
}
