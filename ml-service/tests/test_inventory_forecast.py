from datetime import date, timedelta
from zoneinfo import ZoneInfo
from datetime import datetime
import pandas as pd
import pytest

from app.schemas.inventory import ForecastRequest
from app.services.chronos_service import choose_device, forecast
from app.services import chronos_service


def observations():
    from app.config import FORECAST_TIMEZONE
    start = datetime.now(ZoneInfo(FORECAST_TIMEZONE)).date() - timedelta(days=90)
    return [{"date": start + timedelta(days=i), "demand": float(i % 4)} for i in range(90)]


def test_request_accepts_90_consecutive_observations():
    body = ForecastRequest(itemId="item-1", history=observations())
    assert len(body.history) == 90


@pytest.mark.parametrize("mutator", [
    lambda rows: rows[:-1],
    lambda rows: rows[:20] + [rows[19]] + rows[21:],
    lambda rows: rows[:10] + [dict(rows[10], demand=-1)] + rows[11:],
    lambda rows: rows[:10] + [dict(rows[10], demand=None)] + rows[11:],
    lambda rows: list(reversed(rows)),
])
def test_request_rejects_invalid_history(mutator):
    with pytest.raises(ValueError):
        ForecastRequest(itemId="item-1", history=mutator(observations()))


def test_device_selection_falls_back_to_cpu_and_selects_cuda():
    original = chronos_service.MODEL_DEVICE
    try:
        chronos_service.MODEL_DEVICE = "auto"
        assert choose_device(False) == "cpu"
        assert choose_device(True) == "cuda"
    finally:
        chronos_service.MODEL_DEVICE = original


def test_chronos_dataframe_quantiles_are_returned_for_both_horizons():
    class FakePipeline:
        def predict_df(self, frame, **kwargs):
            assert len(frame) == 90
            assert kwargs["prediction_length"] == 30
            return pd.DataFrame({"0.1": [1.0] * 30, "0.5": [2.0] * 30, "0.9": [4.0] * 30})

    result = forecast(FakePipeline(), observations())
    assert len(result["next7Days"]["daily"]) == 7
    assert len(result["next30Days"]["daily"]) == 30
    assert result["next7Days"]["p10"] == 7
    assert result["next30Days"]["p50"] == 60
    assert result["next30Days"]["totalsAreApproximate"] is True


def test_model_loading_failure_is_not_hidden(monkeypatch):
    def fail(*_args, **_kwargs):
        raise OSError("weights unavailable")
    monkeypatch.setattr(chronos_service.Chronos2Pipeline, "from_pretrained", fail)
    with pytest.raises(OSError):
        chronos_service.load_pipeline()


@pytest.mark.skipif(__import__("os").getenv("RUN_CHRONOS_INTEGRATION") != "1", reason="downloads and runs real Chronos-2 weights")
def test_real_chronos2_integration():
    pipeline = chronos_service.load_pipeline()
    result = forecast(pipeline, [{"date": row["date"], "demand": row["demand"]} for row in observations()])
    assert len(result["next30Days"]["daily"]) == 30


def test_service_authentication_rejects_missing_key(monkeypatch):
    from fastapi.testclient import TestClient
    import app.main as service

    monkeypatch.setattr(service, "SERVICE_API_KEY", "a" * 32)
    monkeypatch.setattr(service, "load_pipeline", lambda: object())
    rows = [{**row, "date": row["date"].isoformat()} for row in observations()]
    with TestClient(service.app) as client:
        response = client.post("/internal/inventory/forecast", json={"itemId": "item-1", "history": rows})
    assert response.status_code == 401

