import os

MODEL_ID = os.getenv("MODEL_ID", "amazon/chronos-2")
MODEL_DEVICE = os.getenv("MODEL_DEVICE", "auto").lower()
SERVICE_API_KEY = os.getenv("ML_SERVICE_API_KEY", "")
FORECAST_TIMEZONE = os.getenv("FORECAST_TIMEZONE", "Asia/Kolkata")
MIN_HISTORY_DAYS = int(os.getenv("MIN_HISTORY_DAYS", "5"))

