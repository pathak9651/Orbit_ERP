from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo
from pydantic import BaseModel, ConfigDict, Field, model_validator


class Observation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    date: date
    demand: float = Field(ge=0, le=1_000_000_000)


class ForecastRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    itemId: str = Field(min_length=1, max_length=80)
    history: list[Observation] = Field(min_length=90, max_length=90)

    @model_validator(mode="after")
    def validate_daily_history(self):
        dates = [row.date for row in self.history]
        if dates != sorted(dates) or len(set(dates)) != 90:
            raise ValueError("History must contain 90 unique dates in chronological order.")
        if any((right - left) != timedelta(days=1) for left, right in zip(dates, dates[1:])):
            raise ValueError("History dates must be consecutive calendar days.")
        from app.config import FORECAST_TIMEZONE
        expected_last_day = datetime.now(ZoneInfo(FORECAST_TIMEZONE)).date() - timedelta(days=1)
        if dates[-1] != expected_last_day:
            raise ValueError("History must end on the last complete local calendar day.")
        return self


class DailyForecast(BaseModel):
    date: date
    p10: float = Field(ge=0)
    p50: float = Field(ge=0)
    p90: float = Field(ge=0)


class HorizonForecast(BaseModel):
    predictedDemand: float
    p10: float
    p50: float
    p90: float
    totalsAreApproximate: bool = True
    daily: list[DailyForecast]


class ForecastResponse(BaseModel):
    model: dict[str, str]
    generatedAt: str
    forecast: dict[str, HorizonForecast]

