from contextlib import asynccontextmanager
from datetime import datetime, timezone
import hmac
import logging
import os
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

load_dotenv()

from app.config import MODEL_ID, SERVICE_API_KEY
from app.schemas.inventory import ForecastRequest
from app.services.chronos_service import forecast, load_pipeline

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
logger = logging.getLogger("ml-service")


@asynccontextmanager
async def lifespan(app: FastAPI):
    if len(SERVICE_API_KEY) < 32:
        raise RuntimeError("ML_SERVICE_API_KEY must contain at least 32 characters")
    try:
        ZoneInfo(os.getenv("FORECAST_TIMEZONE", "Asia/Kolkata"))
    except ZoneInfoNotFoundError as exc:
        raise RuntimeError("FORECAST_TIMEZONE must be a valid IANA timezone") from exc
    if not 1 <= int(os.getenv("MIN_HISTORY_DAYS", "5")) <= 90:
        raise RuntimeError("MIN_HISTORY_DAYS must be between 1 and 90")
    app.state.pipeline = load_pipeline()
    yield
    app.state.pipeline = None


app = FastAPI(title="Orbit ERP internal forecasting", docs_url=None, redoc_url=None, lifespan=lifespan)


@app.middleware("http")
async def cap_request_size(request: Request, call_next):
    content_length = request.headers.get("content-length")
    if content_length and content_length.isdigit() and int(content_length) > 32_000:
        return JSONResponse(status_code=413, content={"detail": "Request body is too large."})
    return await call_next(request)


@app.exception_handler(Exception)
async def safe_internal_error(_request: Request, _exc: Exception):
    logger.exception("Unhandled inference service error")
    return JSONResponse(status_code=500, content={"detail": "Forecast inference failed."})


@app.post("/internal/inventory/forecast")
def inventory_forecast(body: ForecastRequest, request: Request, x_ml_service_key: str = Header(default="")):
    if not hmac.compare_digest(x_ml_service_key, SERVICE_API_KEY):
        raise HTTPException(status_code=401, detail="Internal service authentication failed.")
    if sum(observation.demand > 0 for observation in body.history) < int(os.getenv("MIN_HISTORY_DAYS", "5")):
        raise HTTPException(status_code=422, detail="Sales history contains too few days with demand.")
    try:
        result = forecast(request.app.state.pipeline, [
            {"date": row.date, "demand": row.demand} for row in body.history
        ])
    except Exception as exc:
        logger.exception("Chronos-2 inference failed")
        raise HTTPException(status_code=502, detail="Chronos-2 inference failed.") from exc
    return {
        "model": {"name": "Amazon Chronos-2", "version": MODEL_ID},
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "forecast": result,
    }

