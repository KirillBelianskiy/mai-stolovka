"""Weekly schedules use ISO weekdays and zero-padded local Moscow wall-clock minutes."""

from datetime import date
from typing import Annotated, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from order_service.domain.orders import OrderError
from order_service.infrastructure.models import WeeklyTemplate

LocalMinute = Annotated[str, Field(pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")]
Duration = Annotated[int, Field(strict=True, ge=1, le=1439)]
Weekday = Annotated[int, Field(strict=True, ge=1, le=7)]


def minute_of_day(value: str) -> int:
    return int(value[:2]) * 60 + int(value[3:])


class ExceptionWindow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    opens_at: LocalMinute
    closes_at: LocalMinute
    max_duration_minutes: Duration


class TemplateWrite(BaseModel):
    model_config = ConfigDict(extra="forbid", from_attributes=True)
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
    opens_at: LocalMinute
    closes_at: LocalMinute
    weekdays: Annotated[list[Weekday], Field(min_length=1, max_length=7)]
    capacity: Annotated[int, Field(strict=True, ge=1, le=2147483647)]
    default_duration_minutes: Duration
    max_duration_minutes: Duration
    enabled: bool
    exceptions: list[ExceptionWindow] = Field(default_factory=list)

    @model_validator(mode="after")
    def valid_schedule(self) -> Self:
        if len(set(self.weekdays)) != len(self.weekdays):
            raise ValueError("Дни недели должны быть уникальными")
        span = minute_of_day(self.closes_at) - minute_of_day(self.opens_at)
        if not self.default_duration_minutes <= self.max_duration_minutes <= span:
            raise ValueError("Проверьте время работы и длительность посещения")
        previous_end = self.opens_at
        for window in sorted(self.exceptions, key=lambda item: item.opens_at):
            if not previous_end <= window.opens_at < window.closes_at <= self.closes_at:
                raise ValueError("Особые периоды должны быть внутри шаблона и не пересекаться")
            if window.max_duration_minutes >= self.max_duration_minutes:
                raise ValueError("Лимит особого периода должен быть меньше максимума шаблона")
            previous_end = window.closes_at
        return self


class TemplateRead(TemplateWrite):
    id: UUID


async def lock_booking_schedule(db: AsyncSession, *, shared: bool = False) -> None:
    # Shared during checkout, exclusive during schedule writes, including the first insert.
    fn = "pg_advisory_xact_lock_shared" if shared else "pg_advisory_xact_lock"
    await db.execute(text(f"SELECT {fn}(70570100)"))


async def get_day_templates(db: AsyncSession, business_date: date) -> list[WeeklyTemplate]:
    rows = await db.scalars(
        select(WeeklyTemplate)
        .where(
            WeeklyTemplate.enabled,
            WeeklyTemplate.weekdays.contains([business_date.isoweekday()]),
        )
        .order_by(WeeklyTemplate.opens_at)
    )
    return list(rows)


async def require_legacy_schedule(db: AsyncSession) -> None:
    await lock_booking_schedule(db, shared=True)
    if await db.scalar(select(WeeklyTemplate.id).limit(1)):
        raise OrderError(409, "WEEKLY_SCHEDULE_ACTIVE", "Расписание управляется шаблонами")


async def save_template(
    db: AsyncSession, body: TemplateWrite, template_id: UUID | None = None
) -> WeeklyTemplate:
    await lock_booking_schedule(db)
    template = await db.get(WeeklyTemplate, template_id) if template_id else WeeklyTemplate()
    if template is None:
        raise OrderError(404, "TEMPLATE_NOT_FOUND", "Шаблон не найден")
    if body.enabled:
        overlaps = select(WeeklyTemplate.weekdays).where(
            WeeklyTemplate.enabled,
            WeeklyTemplate.opens_at < body.closes_at,
            WeeklyTemplate.closes_at > body.opens_at,
        )
        if template_id is not None:
            overlaps = overlaps.where(WeeklyTemplate.id != template_id)
        if any(set(body.weekdays).intersection(days) for days in await db.scalars(overlaps)):
            raise OrderError(409, "TEMPLATE_OVERLAP", "Время пересекается с действующим шаблоном")
    for key, value in body.model_dump().items():
        setattr(template, key, value)
    db.add(template)
    await db.flush()
    return template
