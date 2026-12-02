import asyncio
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

from order_service.api import occupancy as occupancy_api


def test_occupancy_uses_current_moscow_minute_and_disabled_gap(monkeypatch) -> None:
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 12, 2, 9, 10, tzinfo=UTC).astimezone(tz)

    monkeypatch.setattr(occupancy_api, "datetime", Clock)
    templates = [
        SimpleNamespace(opens_at="10:00", closes_at="12:25", capacity=2),
        SimpleNamespace(opens_at="12:30", closes_at="13:00", capacity=3),
    ]
    monkeypatch.setattr(occupancy_api, "get_day_templates", AsyncMock(return_value=templates))
    monkeypatch.setattr(
        occupancy_api,
        "reservation_intervals",
        AsyncMock(
            return_value=[
                (
                    datetime(2026, 12, 2, 9, 20, tzinfo=UTC),
                    datetime(2026, 12, 2, 9, 35, tzinfo=UTC),
                ),
            ]
        ),
    )
    timeline = asyncio.run(occupancy_api.occupancy(None, None))
    assert timeline.date == "2026-12-02"
    assert (timeline.current_minute, timeline.closing_minute) == (730, 780)
    assert [(p.minute, p.capacity, p.reserved) for p in timeline.points] == [
        (730, 2, 0),
        (740, 2, 1),
        (745, None, 1),
        (750, 3, 1),
        (755, 3, 0),
        (780, None, 0),
    ]
