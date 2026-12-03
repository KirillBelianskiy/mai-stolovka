from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi import APIRouter
from pydantic import BaseModel

from order_service.api.dependencies import Session
from order_service.api.slots import Admin
from order_service.application.availability import occupancy_by_minute, reservation_intervals
from order_service.application.templates import get_day_templates, minute_of_day

router = APIRouter(prefix="/schedule/occupancy", tags=["weekly schedule"])
MOSCOW = ZoneInfo("Europe/Moscow")


class OccupancyPoint(BaseModel):
    minute: int
    capacity: int | None
    reserved: int


class OccupancyRead(BaseModel):
    date: str
    current_minute: int
    closing_minute: int
    points: list[OccupancyPoint]


@router.get("", response_model=OccupancyRead)
async def occupancy(admin: Admin, db: Session) -> OccupancyRead:
    now = datetime.now(MOSCOW)
    day = now.date()
    current = now.hour * 60 + now.minute
    windows = [
        (minute_of_day(template.opens_at), minute_of_day(template.closes_at), template.capacity)
        for template in await get_day_templates(db, day)
    ]
    closing = max([current, *(end for _, end, _ in windows)])
    booked = occupancy_by_minute(day, await reservation_intervals(db, day))
    points: list[OccupancyPoint] = []
    previous = None
    for minute in range(current, closing + 1):
        capacity = next((size for start, end, size in windows if start <= minute < end), None)
        value = (capacity, booked[minute])
        if value != previous:
            points.append(OccupancyPoint(minute=minute, capacity=capacity, reserved=value[1]))
            previous = value
    return OccupancyRead(
        date=day.isoformat(), current_minute=current, closing_minute=closing, points=points
    )
