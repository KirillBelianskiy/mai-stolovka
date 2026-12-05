"""Moscow business-day availability. Checkout reads the same rules under database locks."""

from collections import defaultdict
from collections.abc import Iterable
from datetime import UTC, date, datetime, time, timedelta
from itertools import pairwise
from zoneinfo import ZoneInfo

from sqlalchemy import Result, or_, select, text, union_all
from sqlalchemy.ext.asyncio import AsyncSession

from order_service.application.schemas import AvailabilityRead, BookingOption, FulfillmentType
from order_service.application.templates import lock_booking_schedule
from order_service.domain.orders import OrderStatus
from order_service.infrastructure.checkout_models import CheckoutIntent
from order_service.infrastructure.models import Order, TimeSlot, WeeklyTemplate

MOSCOW = ZoneInfo("Europe/Moscow")
DAY_MINUTES = 1440


def minute_of(value: time) -> int:
    return value.hour * 60 + value.minute


async def lock_business_day(db: AsyncSession, day: date) -> None:
    # Schedule mutations take the exclusive form of this first lock. Checkouts on different
    # business days share it; competing seat allocations on the same day serialize.
    await lock_booking_schedule(db, shared=True)
    await db.execute(text("SELECT pg_advisory_xact_lock(70570101, :day)"), {"day": day.toordinal()})


async def reservation_intervals(db: AsyncSession, day: date) -> list[tuple[datetime, datetime]]:
    midnight = datetime.combine(day, time.min, MOSCOW)
    tomorrow = midnight + timedelta(days=1)
    # Issuance does not vacate a table. Both flexible and legacy orders occupy their
    # booked interval through its end, unless an eligible cancellation has committed.
    flexible = select(Order.booking_start, Order.booking_end).where(
        Order.fulfillment_type == "DINE_IN",
        Order.status != OrderStatus.CANCELLED,
        Order.booking_start < tomorrow,
        Order.booking_end > midnight,
    )
    legacy = (
        select(TimeSlot.start_time, TimeSlot.end_time)
        .join(Order, Order.slot_id == TimeSlot.id)
        .where(
            Order.fulfillment_type.is_(None),
            Order.status != OrderStatus.CANCELLED,
            TimeSlot.start_time < tomorrow,
            TimeSlot.end_time > midnight,
        )
    )
    holds = select(CheckoutIntent.booking_start, CheckoutIntent.booking_end).where(
        or_(CheckoutIntent.fulfillment_type == "DINE_IN", CheckoutIntent.slot_id.is_not(None)),
        CheckoutIntent.released_at.is_(None),
        CheckoutIntent.order_id.is_(None),
        CheckoutIntent.expires_at > datetime.now(UTC),
        CheckoutIntent.booking_start < tomorrow,
        CheckoutIntent.booking_end > midnight,
    )
    rows: Result[tuple[datetime | None, datetime | None]] = await db.execute(
        union_all(flexible, legacy, holds)
    )
    return [(start, end) for start, end in rows if start is not None and end is not None]


def occupancy_by_minute(day: date, intervals: Iterable[tuple[datetime, datetime]]) -> list[int]:
    """Peak within each minute, including legacy bookings with sub-minute endpoints."""
    midnight = datetime.combine(day, time.min, MOSCOW)
    tomorrow = midnight + timedelta(days=1)
    deltas: dict[datetime, int] = defaultdict(int)
    for start, end in intervals:
        start, end = max(start, midnight), min(end, tomorrow)
        if start < end:
            deltas[start] += 1
            deltas[end] -= 1
    peaks = [0] * DAY_MINUTES
    occupancy = 0
    for start, end in pairwise(sorted(deltas)):
        occupancy += deltas[start]
        if occupancy:
            first = (start - midnight) // timedelta(minutes=1)
            last = (end - midnight - timedelta(microseconds=1)) // timedelta(minutes=1)
            for i in range(first, last + 1):
                peaks[i] = max(peaks[i], occupancy)
    return peaks


def availability_for_day(
    day: date,
    mode: FulfillmentType,
    requested: time | None,
    duration: int | None,
    templates: Iterable[WeeklyTemplate],
    occupancy: list[int],
    now: datetime,
) -> AvailabilityRead:
    midnight = datetime.combine(day, time.min, MOSCOW)
    requested_minute = minute_of(requested) if requested else None
    # Cutoff is strict: a start at the current instant is already closed.
    earliest = max(0, (now - midnight) // timedelta(minutes=1) + 1)
    candidates: list[tuple[int, BookingOption]] = []
    for template in templates:
        if not template.enabled or day.isoweekday() not in template.weekdays:
            continue
        opening = minute_of(time.fromisoformat(template.opens_at))
        closing = minute_of(time.fromisoformat(template.closes_at))
        limits = [
            (
                minute_of(time.fromisoformat(window["opens_at"])),
                minute_of(time.fromisoformat(window["closes_at"])),
                window["max_duration_minutes"],
            )
            for window in template.exceptions
        ]
        durations = sorted(
            {
                *range(15, template.max_duration_minutes + 1, 15),
                template.default_duration_minutes,
                template.max_duration_minutes,
                *(limit for _, _, limit in limits),
            }
        )
        next_full = closing
        for minute in range(closing - 1, max(opening, earliest) - 1, -1):
            start = midnight + timedelta(minutes=minute)
            options: list[int] = []
            chosen = None
            if mode == "DINE_IN":
                if occupancy[minute] >= template.capacity:
                    next_full = minute
                    continue
                # For a future exception [a,b), a visit can stop exactly at a or
                # intersect it and be no longer than its limit. All bounds are monotone.
                longest = min(
                    [next_full - minute, template.max_duration_minutes]
                    + [max(a - minute, limit) for a, b, limit in limits if b > minute]
                )
                if longest < 1 or (duration is not None and not 1 <= duration <= longest):
                    continue
                options = [length for length in durations if length < longest] + [longest]
                chosen = duration or max(
                    (length for length in options if length <= template.default_duration_minutes),
                    default=options[0],
                )
                if chosen not in options:
                    options = sorted([*options, chosen])
            candidates.append(
                (
                    minute,
                    BookingOption(
                        start_time=start,
                        end_time=start + timedelta(minutes=chosen) if chosen is not None else None,
                        duration_minutes=chosen,
                        duration_options=options,
                    ),
                )
            )
    target = earliest if requested_minute is None else requested_minute
    candidates.sort(key=lambda pair: (abs(pair[0] - target), pair[0]))
    selection = next((option for minute, option in candidates if minute == requested_minute), None)
    return AvailabilityRead(
        date=day,
        fulfillment_type=mode,
        selection=selection,
        alternatives=[option for minute, option in candidates if minute != requested_minute][:3],
    )


async def availability(
    db: AsyncSession, day: date, mode: FulfillmentType, requested: time | None, duration: int | None
) -> AvailabilityRead:
    templates = await db.scalars(select(WeeklyTemplate).where(WeeklyTemplate.enabled.is_(True)))
    occupancy = (
        occupancy_by_minute(day, await reservation_intervals(db, day)) if mode == "DINE_IN" else []
    )
    return availability_for_day(
        day, mode, requested, duration, templates, occupancy, datetime.now(UTC)
    )
