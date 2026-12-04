# Orbit ERP Chronos-2 service

This private FastAPI service runs the pretrained Amazon Chronos-2 time-series model locally. Chronos-2 is a 120M-parameter zero-shot forecasting model that produces probabilistic quantile forecasts. Orbit's Node.js server sends it only a product identifier and 90 daily sales totals; this service has no database connection, ERP JWT access, or stock mutation capability.

## Setup

Use Python 3.10 or newer. Create an isolated environment from this directory:

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
```

Install PyTorch for the host before the remaining requirements. CPU example:

```powershell
python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
```

For CUDA, install the wheel matching the host's CUDA driver from the [official PyTorch selector](https://pytorch.org/get-started/locally/), then install the service dependencies:

```powershell
python -m pip install -r requirements.txt
Copy-Item .env.example .env
```

`chronos-forecasting==2.3.2` is pinned. It provides `Chronos2Pipeline` and `predict_df`; the service requests quantiles 0.1, 0.5, and 0.9 from `amazon/chronos-2`. The first startup downloads model weights from Hugging Face into the local model cache. Keep that cache available between restarts. CPU inference is supported but can take longer; `ML_SERVICE_TIMEOUT_MS` on the Node side defaults to 120 seconds.

Set `ML_SERVICE_API_KEY` in `ml-service/.env` to a random secret of at least 32 characters. Set the identical value in `server/.env`. Set `MODEL_DEVICE=auto` to select CUDA when available and CPU otherwise. `FORECAST_TIMEZONE` defaults to `Asia/Kolkata`.

## Start

```powershell
python -m uvicorn app.main:app --host 127.0.0.1 --port 8001 --workers 1
```

The Node server uses `ML_SERVICE_URL=http://127.0.0.1:8001`. Run one worker per model process to avoid loading duplicate weights. If using containers, put both services on a private network and do not publish port 8001 to the host or internet. The included Dockerfile binds within the container; network publishing is a deploy-time choice.

Start Orbit ERP from the repository root in another terminal:

```powershell
npm run dev
```

Configure `INVENTORY_SALES_LEDGER_COMPLETE_FROM=YYYY-MM-DD` in `server/.env` only after verifying the sale ledger is complete from that date. Forecasts remain unavailable until a full 90-day window begins on or after the configured coverage date. The configurable minimum is 5 distinct sales days by default. Keep Node's `INVENTORY_FORECAST_MIN_SALES_DAYS` and Python's `MIN_HISTORY_DAYS` aligned; this is a heuristic, not an experimentally validated quality threshold.

## Internal API

`POST /internal/inventory/forecast` requires `X-ML-Service-Key` and accepts exactly 90 chronological consecutive daily observations. This abbreviated JSON shows the record shape only; a real request must include all 90 rows:

```json
{
  "itemId": "64b000000000000000000001",
  "history": [{ "date": "2026-01-01", "demand": 0 }]
}
```

The successful response contains the model identifier, generation time, and `next7Days`/`next30Days` data with daily P10/P50/P90 values. Horizon totals sum the daily quantiles; they are explicitly marked approximate because marginal daily quantiles do not determine the exact quantiles of cumulative demand.

In Orbit, an administrator opens **Inventory**, selects **Demand forecast** beside a product, then sees stock context, historical daily demand, 30 forecast days and an uncertainty range. Forecasts are experimental estimates, not guaranteed sales or reorder instructions.

## Testing

```powershell
python -m pytest
```

The default suite mocks inference. To run the optional real-model integration test (downloads weights and uses the configured CPU/GPU):

```powershell
$env:RUN_CHRONOS_INTEGRATION = '1'
python -m pytest -k real_chronos2_integration
```

## Troubleshooting

- **Missing key at startup:** set the same `ML_SERVICE_API_KEY` in both service environments.
- **Model download fails:** verify Hugging Face connectivity, disk space, and access to the model repository; no external inference API is used.
- **CUDA unavailable:** use `MODEL_DEVICE=auto` or `cpu`, and install the PyTorch wheel matching the installed driver.
- **Insufficient history:** verify `INVENTORY_SALES_LEDGER_COMPLETE_FROM`, product age, and the recorded sale history. Purchase/opening entries are excluded.
- **Node reports unavailable/timeout:** check that port 8001 is reachable only from the Node service and adjust `ML_SERVICE_TIMEOUT_MS` within 1,000–300,000 ms.

## License and attribution

Chronos-2 model weights are published by Amazon under Apache License 2.0. See the [model card](https://huggingface.co/amazon/chronos-2) and the [Chronos-forecasting source repository](https://github.com/amazon-science/chronos-forecasting) for license text, attribution, and citation. This service does not redistribute model weights.

## Backtesting roadmap

Before describing forecasts as reliable, evaluate rolling historical 7-day and 30-day forecasts against actual sales, compare with a simple baseline, and report MAE/WAPE across products and demand patterns. The current feature is experimental and has not been backtested for Orbit data.
