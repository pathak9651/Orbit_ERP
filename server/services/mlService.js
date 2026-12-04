
const DEFAULT_TIMEOUT_MS = 120_000

function validateForecastResult(result) {
  const finite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
  if (!result?.forecast || !result?.model?.name || !result?.model?.version || !Number.isFinite(Date.parse(result.generatedAt))) return false
  let firstForecastDate = ''
  for (const [key, length] of [['next7Days', 7], ['next30Days', 30]]) {
    const horizon = result.forecast[key]
    if (!horizon || horizon.totalsAreApproximate !== true || !['p10', 'p50', 'p90', 'predictedDemand'].every((field) => finite(horizon[field]))) return false
    if (!Array.isArray(horizon.daily) || horizon.daily.length !== length) return false
    if (key === 'next30Days') firstForecastDate = horizon.daily[0]?.date || ''
    if (horizon.daily.some((row, index) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !['p10', 'p50', 'p90'].every((field) => finite(row[field]))) return true
      const date = new Date(`${row.date}T00:00:00.000Z`)
      if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== row.date) return true
      if (index && date.getTime() - new Date(`${horizon.daily[index - 1].date}T00:00:00.000Z`).getTime() !== 86_400_000) return true
      return row.p10 > row.p50 || row.p50 > row.p90
    })) return false
    const sums = horizon.daily.reduce((total, row) => ({ p10: total.p10 + row.p10, p50: total.p50 + row.p50, p90: total.p90 + row.p90 }), { p10: 0, p50: 0, p90: 0 })
    if (Math.abs(sums.p10 - horizon.p10) > 1e-6 || Math.abs(sums.p50 - horizon.p50) > 1e-6 || Math.abs(sums.p90 - horizon.p90) > 1e-6 || Math.abs(sums.p50 - horizon.predictedDemand) > 1e-6) return false
  }
  if (result.forecast.next7Days.daily[0]?.date !== firstForecastDate) return false
  if (result.forecast.next7Days.daily.some((row, index) => row.date !== result.forecast.next30Days.daily[index]?.date)) return false
  return true
}

export async function requestInventoryForecast(payload) {
  const baseUrl = process.env.ML_SERVICE_URL
  const apiKey = process.env.ML_SERVICE_API_KEY
  const timeoutMs = Number(process.env.ML_SERVICE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS)

  if (!baseUrl || !apiKey || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300_000) {
    const error = new Error('ML service configuration is missing.')
    error.status = 503
    throw error
  }

  let response

  try {
    response = await fetch(
      `${baseUrl.replace(/\/$/, '')}/internal/inventory/forecast`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ML-Service-Key': apiKey
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
      }
    )
  } catch (cause) {
    const timedOut = cause?.name === 'TimeoutError' || cause?.name === 'AbortError'
    const error = new Error(timedOut ? 'Inventory forecasting service timed out.' : 'Inventory forecasting service is currently unavailable.')
    error.status = timedOut ? 504 : 503
    error.cause = cause
    throw error
  }

  const result = await response.json().catch(() => ({}))

  if (!response.ok) {
    const error = new Error(
      response.status >= 500 ? 'Could not generate inventory forecast.' : (result.detail || 'Could not generate inventory forecast.')
    )
    error.status = response.status >= 500 ? 502 : response.status
    throw error
  }

  if (!validateForecastResult(result)) {
    const error = new Error('Inventory forecasting service returned an invalid response.')
    error.status = 502
    throw error
  }

  return result
}
