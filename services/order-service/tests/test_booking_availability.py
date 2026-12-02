from datetime import UTC, date, datetime, time

from order_service.application.availability import MOSCOW, availability_for_day, occupancy_by_minute
from order_service.infrastructure.models import WeeklyTemplate

DAY = date(2026, 12, 7)


def local(hour, minute):
    return datetime.combine(DAY, time(hour, minute), MOSCOW)


def template(*, capacity=2, exceptions=None):
    return WeeklyTemplate(
        enabled=True,
        weekdays=[1],
        opens_at="10:00",
        closes_at="15:00",
        capacity=capacity,
        default_duration_minutes=30,
        max_duration_minutes=60,
        exceptions=exceptions or [],
    )


def check(start, duration, *, occupied=(), schedule=None, now=None):
    return availability_for_day(
        DAY,
        "DINE_IN",
        start,
        duration,
        [schedule or template()],
        occupancy_by_minute(DAY, occupied),
        now or local(9, 0),
    )


def test_fragmented_reservations_use_peak_and_allow_touching_ends():
    occupied = [(local(12, 0), local(12, 15)), (local(12, 15), local(12, 30))]
    assert check(time(12), 30, occupied=occupied).selection is not None
    rejected = check(time(12), 30, occupied=occupied, schedule=template(capacity=1))
    assert rejected.selection is None
    assert rejected.alternatives


def test_strictest_intersected_exception_and_exact_boundary():
    schedule = template(
        exceptions=[
            {"opens_at": "12:00", "closes_at": "12:30", "max_duration_minutes": 15},
            {"opens_at": "12:30", "closes_at": "13:00", "max_duration_minutes": 20},
        ]
    )
    assert check(time(11, 30), 30, schedule=schedule).selection is not None
    assert check(time(11, 40), 30, schedule=schedule).selection is None
    assert check(time(12, 25), 20, schedule=schedule).selection is None
    assert check(time(12, 30), 20, schedule=schedule).selection is not None


def test_cutoff_uses_moscow_minute_even_when_now_is_utc():
    now = local(11, 59).astimezone(UTC)
    assert check(time(11, 59), 30, now=now).selection is None
    assert check(time(12, 0), 30, now=now).selection is not None


def test_custom_whole_minutes_fit_the_actual_time_before_closing():
    selection = check(time(14, 53), None).selection
    assert selection is not None
    assert max(selection.duration_options) == 7
    custom = check(time(14, 53), 3).selection
    assert custom is not None
    assert custom.end_time == local(14, 56)
    assert check(time(14, 53), 8).selection is None
