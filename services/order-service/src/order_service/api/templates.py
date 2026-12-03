from uuid import UUID

from fastapi import APIRouter
from sqlalchemy import select

from order_service.api.dependencies import Session
from order_service.api.slots import Admin
from order_service.application.templates import TemplateRead, TemplateWrite, save_template
from order_service.infrastructure.models import WeeklyTemplate

router = APIRouter(prefix="/schedule/templates", tags=["weekly schedule"])


@router.get("", response_model=list[TemplateRead])
async def list_templates(admin: Admin, db: Session) -> list[WeeklyTemplate]:
    rows = await db.scalars(
        select(WeeklyTemplate).order_by(WeeklyTemplate.opens_at, WeeklyTemplate.id)
    )
    return list(rows)


@router.post("", response_model=TemplateRead, status_code=201)
async def create_template(admin: Admin, body: TemplateWrite, db: Session) -> WeeklyTemplate:
    async with db.begin():
        return await save_template(db, body)


@router.put("/{template_id}", response_model=TemplateRead)
async def update_template(
    template_id: UUID, admin: Admin, body: TemplateWrite, db: Session
) -> WeeklyTemplate:
    async with db.begin():
        return await save_template(db, body, template_id)
