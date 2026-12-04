from datetime import date, timedelta
import logging
import math
import threading
import pandas as pd
import torch
from chronos import Chronos2Pipeline

from app.config import MODEL_DEVICE, MODEL_ID

logger = logging.getLogger("chronos")
INFERENCE_LOCK = threading.Lock()


def choose_device(cuda_available=None):
    available = torch.cuda.is_available() if cuda_available is None else cuda_available
    if MODEL_DEVICE == "auto":
        return "cuda" if available else "cpu"
    if MODEL_DEVICE == "cuda" and not available:
        logger.warning("CUDA requested but unavailable; using CPU")
        return "cpu"
    if MODEL_DEVICE not in {"cpu", "cuda"}:
        raise ValueError("MODEL_DEVICE must be auto, cpu, or cuda")
    return MODEL_DEVICE


def load_pipeline():
    if MODEL_ID != "amazon/chronos-2":
        raise ValueError("Only the amazon/chronos-2 model is supported")
    device = choose_device()
    logger.info("Loading %s on %s", MODEL_ID, device)
    try:
        pipeline = Chronos2Pipeline.from_pretrained(MODEL_ID, device_map=device)
    except Exception:
        logger.exception("Failed to load %s on %s", MODEL_ID, device)
        raise
    logger.info("Loaded %s on %s", MODEL_ID, device)
    return pipeline


def _number(row, quantile):
    # predict_df emits quantile columns named as decimal levels (e.g. "0.1").
    value = row.get(str(quantile), row.get(quantile))
    result = float(value)
    if not math.isfinite(result):
        raise ValueError("Model returned a non-finite forecast")
    return max(0.0, result)


def forecast(pipeline, observations):
    first = observations[0]["date"]
    frame = pd.DataFrame({
        "item_id": ["inventory-item"] * len(observations),
        "timestamp": pd.to_datetime([row["date"] for row in observations]),
        "target": [float(row["demand"]) for row in observations],
    })
    with INFERENCE_LOCK:
        result = pipeline.predict_df(
            frame,
            prediction_length=30,
            quantile_levels=[0.1, 0.5, 0.9],
            id_column="item_id",
            timestamp_column="timestamp",
            target="target",
            freq="D",
        )
    if len(result) != 30:
        raise ValueError("Model returned an unexpected forecast length")
    daily = []
    for index, row in result.reset_index(drop=True).iterrows():
        forecast_date = first + timedelta(days=90 + index)
        p10, p50, p90 = (_number(row, q) for q in (0.1, 0.5, 0.9))
        # Quantile crossings can occur in numeric output; enforce a valid range.
        p10, p90 = min(p10, p50), max(p90, p50)
        daily.append({"date": forecast_date.isoformat(), "p10": p10, "p50": p50, "p90": p90})

    def horizon(length):
        rows = daily[:length]
        median_sum = sum(row["p50"] for row in rows)
        low_sum = sum(row["p10"] for row in rows)
        high_sum = sum(row["p90"] for row in rows)
        return {
            "predictedDemand": median_sum,
            "p10": low_sum,
            "p50": median_sum,
            "p90": high_sum,
            "totalsAreApproximate": True,
            "daily": rows,
        }

    return {"next7Days": horizon(7), "next30Days": horizon(30)}

