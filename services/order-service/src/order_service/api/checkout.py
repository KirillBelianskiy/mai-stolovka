from datetime import UTC, datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select

from order_service.api.dependencies import Session
from order_service.api.orders import Client
from order_service.application.checkout import (
    TERMINAL_STATES,
    advance,
    apply_payment,
    owned_card,
    release,
    reserve,
)
from order_service.application.schemas import OrderCreate
from order_service.application.service import lock_settings
from order_service.domain.orders import OrderError
from order_service.infrastructure.checkout_models import CheckoutIntent, SavedCard
from order_service.infrastructure.yookassa import YooKassa, provider_id

router = APIRouter(prefix="/checkout", tags=["checkout"])
hooks = APIRouter(include_in_schema=False)


class CheckoutInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    order: OrderCreate
    saved_card_id: UUID | None = None


class CheckoutRead(BaseModel):
    id: UUID
    state: str
    amount: int
    expires_at: datetime
    order_id: UUID | None
    confirmation_token: str | None


class CardRead(BaseModel):
    id: UUID
    last4: str
    scheme: str | None


class MethodsRead(BaseModel):
    enabled: bool
    cards: list[CardRead]


def view(intent: CheckoutIntent) -> CheckoutRead:
    return CheckoutRead(
        id=intent.id,
        state=intent.state,
        amount=intent.amount,
        expires_at=intent.expires_at,
        order_id=intent.order_id,
        confirmation_token=(
            intent.confirmation_token
            if intent.state == "pending" and intent.expires_at > datetime.now(UTC)
            else None
        ),
    )


def no_cache(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"


async def get_owned(db: Session, client: Client, checkout_id: UUID) -> CheckoutIntent:
    intent = await db.scalar(select(CheckoutIntent).filter_by(id=checkout_id, user_id=client.sub))
    if intent is None:
        raise HTTPException(404, "Checkout not found")
    return intent


@router.get("/methods")
async def methods(request: Request, response: Response, client: Client, db: Session) -> MethodsRead:
    settings = request.app.state.settings
    enabled = settings.yookassa_test_enabled
    no_cache(response)
    if not enabled:
        return MethodsRead(enabled=False, cards=[])
    if not settings.yookassa_ready:
        raise HTTPException(503, "TEST checkout is unavailable")
    cards = await db.scalars(
        select(SavedCard)
        .where(
            SavedCard.user_id == client.sub,
            SavedCard.shop_id == settings.yookassa_test_shop_id,
            SavedCard.provider_method.is_not(None),
        )
        .order_by(SavedCard.created_at.desc(), SavedCard.id)
    )
    return MethodsRead(
        enabled=True,
        cards=[CardRead(id=card.id, last4=card.last4, scheme=card.scheme) for card in cards],
    )


@router.delete("/methods/{card_id}", status_code=204)
async def remove_method(card_id: UUID, request: Request, client: Client, db: Session) -> Response:
    settings = request.app.state.settings
    if not settings.yookassa_ready:
        raise HTTPException(503, "TEST checkout is unavailable")
    async with db.begin():
        await lock_settings(db, settings)
        try:
            card = await owned_card(db, client.sub, settings.yookassa_test_shop_id, card_id)
        except OrderError as error:
            if error.status != 404:
                raise
        else:
            card.provider_method = None
            card.last4 = ""
            card.scheme = None
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.post("", status_code=201)
async def start_checkout(
    body: CheckoutInput,
    request: Request,
    response: Response,
    client: Client,
    key: Annotated[UUID, Header(alias="Idempotency-Key")],
) -> CheckoutRead:
    settings = request.app.state.settings
    provider: YooKassa | None = request.app.state.yookassa
    database = request.app.state.database
    if not settings.yookassa_test_enabled:
        raise HTTPException(404, "TEST checkout is disabled")
    if database is None or provider is None:
        raise HTTPException(503, "TEST checkout is unavailable")
    no_cache(response)
    intent = await reserve(
        database, settings, request.app.state.menu, client.sub, key, body.order, body.saved_card_id
    )
    try:
        await advance(database, settings, provider, intent.id)
    except OrderError as error:
        if error.status != 503:
            raise
        # The pending intent is already committed and the worker will reconcile it.
    async with database.sessions() as db:
        return view(await get_owned(db, client, intent.id))


@router.get("/active")
async def active_checkout(response: Response, client: Client, db: Session) -> CheckoutRead | None:
    no_cache(response)
    intent = await db.scalar(
        select(CheckoutIntent)
        .where(
            CheckoutIntent.user_id == client.sub,
            CheckoutIntent.state.not_in(TERMINAL_STATES),
        )
        .order_by((CheckoutIntent.state == "refund_pending"), CheckoutIntent.created_at.desc())
        .limit(1)
    )
    return view(intent) if intent else None


@router.get("/request/{request_key}")
async def checkout_by_key(
    request_key: UUID, response: Response, client: Client, db: Session
) -> CheckoutRead | None:
    no_cache(response)
    intent = await db.scalar(
        select(CheckoutIntent).filter_by(request_key=request_key, user_id=client.sub)
    )
    return view(intent) if intent else None


@router.get("/{checkout_id}")
async def checkout_status(
    checkout_id: UUID, response: Response, client: Client, db: Session
) -> CheckoutRead:
    no_cache(response)
    return view(await get_owned(db, client, checkout_id))


@router.delete("/{checkout_id}")
async def abandon_checkout(
    checkout_id: UUID, request: Request, response: Response, client: Client, db: Session
) -> CheckoutRead:
    no_cache(response)
    async with db.begin():
        await lock_settings(db, request.app.state.settings)
        intent = await db.scalar(
            select(CheckoutIntent).filter_by(id=checkout_id, user_id=client.sub).with_for_update()
        )
        if intent is None:
            raise HTTPException(404, "Checkout not found")
        if intent.state == "pending":
            await release(db, intent)
            intent.confirmation_token = None
            if intent.started_at is None:
                intent.state = "canceled"
                intent.poll_after = None
            else:
                intent.state = "abandoned" if intent.provider_payment else "review"
                intent.poll_after = datetime.now(UTC)
        return view(intent)


class EventObject(BaseModel):
    id: UUID
    metadata: dict[str, str] | None = None


class Notification(BaseModel):
    event: str
    object: EventObject


@hooks.post("/internal/v1/yookassa/webhook")
async def webhook(body: Notification, request: Request) -> Response:
    provider: YooKassa | None = request.app.state.yookassa
    database = request.app.state.database
    if provider is None or database is None:
        raise HTTPException(503, "TEST checkout is unavailable")
    if body.event not in ("payment.succeeded", "payment.canceled"):
        return Response(status_code=200)

    payment_id = str(body.object.id)
    raw_hint = (body.object.metadata or {}).get("checkout_id")
    try:
        hint = UUID(raw_hint) if raw_hint else None
    except ValueError:
        hint = None

    async with database.sessions() as db:
        local = await db.scalar(select(CheckoutIntent).filter_by(provider_payment=payment_id))
        if local is None and hint is not None:
            local = await db.get(CheckoutIntent, hint)
        if (
            local is None
            or local.shop_id != request.app.state.settings.yookassa_test_shop_id
            or local.provider_payment not in (payment_id, None)
            or local.started_at is None
        ):
            return Response(status_code=200)
    payment = await provider.get_payment(provider_id(payment_id))
    await apply_payment(database, request.app.state.settings, local.id, payment)
    return Response(status_code=200)
