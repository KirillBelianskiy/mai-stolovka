"""Reserve bookings before payment and publish orders only after settlement."""

import hashlib
import logging
import re
import time
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import or_, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from order_service.application.availability import MOSCOW, lock_business_day
from order_service.application.schemas import OrderCreate
from order_service.application.service import (
    MenuReader,
    fingerprint,
    lock_settings,
    outbox,
    reserve_booking,
)
from order_service.application.stock import lock_stock, reserve_stock, return_stock
from order_service.config import Settings
from order_service.domain.orders import OrderError, OrderStatus
from order_service.infrastructure.checkout_models import CheckoutIntent, SavedCard
from order_service.infrastructure.database import Database
from order_service.infrastructure.models import ORDER_NUMBER_SEQUENCE, Order, OrderItem, TimeSlot
from order_service.infrastructure.yookassa import (
    CARD_MAX_AMOUNT,
    CARD_MIN_AMOUNT,
    YooKassa,
    matches_amount,
    provider_id,
    unavailable,
    verify_payment,
)

HOLD_LENGTH = timedelta(minutes=5)
PROVIDER_RETRY = timedelta(seconds=15)
REVIEW_RETRY = timedelta(minutes=1)
PROVIDER_CLOCK_MARGIN = timedelta(seconds=30)
PROVIDER_IDEMPOTENCE_LIMIT = timedelta(hours=23)
TERMINAL_STATES = ("paid", "canceled", "expired", "refunded", "refund_failed")
logger = logging.getLogger(__name__)


def checkout_fingerprint(body: OrderCreate, card: UUID | None) -> str:
    return hashlib.sha256(f"{fingerprint(body)}:{card}".encode()).hexdigest()


def validate_replay(intent: CheckoutIntent, digest: str) -> CheckoutIntent:
    if intent.fingerprint != digest:
        raise OrderError(409, "IDEMPOTENCY_CONFLICT", "Use the original checkout details")
    return intent


async def owned_card(db: AsyncSession, user_id: UUID, shop_id: str, card_id: UUID) -> SavedCard:
    card = await db.scalar(
        select(SavedCard)
        .where(
            SavedCard.id == card_id,
            SavedCard.user_id == user_id,
            SavedCard.shop_id == shop_id,
            SavedCard.provider_method.is_not(None),
        )
        .with_for_update()
    )
    if card is None:
        raise OrderError(404, "CARD_NOT_FOUND", "This saved card is unavailable")
    return card


def order_items(intent: CheckoutIntent) -> list[OrderItem]:
    return [
        OrderItem(
            menu_item_id=UUID(item["menu_item_id"]),
            quantity=item["quantity"],
            name_at_moment=item["name_at_moment"],
            price_at_moment=item["price_at_moment"],
            stock_reserved=item["stock_reserved"],
        )
        for item in intent.items
    ]


async def finalize(db: AsyncSession, intent: CheckoutIntent) -> None:
    number = await db.scalar(select(ORDER_NUMBER_SEQUENCE.next_value()))
    order = Order(
        order_number=f"MAI-{number:06d}",
        user_id=intent.user_id,
        slot_id=intent.slot_id,
        fulfillment_type=intent.fulfillment_type,
        booking_start=intent.booking_start if intent.slot_id is None else None,
        booking_end=intent.booking_end if intent.slot_id is None else None,
        status=OrderStatus.PENDING,
        total_amount=intent.amount,
        payment_status="PAID" if intent.amount else "NOT_REQUIRED",
        items=order_items(intent),
    )
    db.add(order)
    await db.flush()
    intent.order_id = order.id
    intent.state = "paid"
    intent.poll_after = None
    db.add(outbox(order, "ORDER_CREATED"))


async def reserve(
    database: Database,
    settings: Settings,
    menu: MenuReader,
    user_id: UUID,
    key: UUID,
    body: OrderCreate,
    card_id: UUID | None,
) -> CheckoutIntent:
    shop_id = settings.yookassa_test_shop_id
    assert shop_id is not None
    digest = checkout_fingerprint(body, card_id)
    async with database.sessions() as db:
        existing = await db.scalar(
            select(CheckoutIntent).filter_by(user_id=user_id, request_key=key)
        )
        if existing is not None:
            return validate_replay(existing, digest)
    started = time.monotonic()
    snapshots = await menu.snapshot([line.menu_item_id for line in body.items])
    dishes = {dish.id: dish for dish in snapshots}
    if len(dishes) != len(snapshots) or set(dishes) != {line.menu_item_id for line in body.items}:
        raise OrderError(503, "INVALID_MENU_SNAPSHOT", "Menu snapshot does not match the cart")
    total = sum(dishes[line.menu_item_id].price * line.quantity for line in body.items)

    async with database.sessions() as db, db.begin():
        await lock_settings(db, settings)
        await db.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:customer, 77001))"),
            {"customer": str(user_id)},
        )
        existing = await db.scalar(
            select(CheckoutIntent).filter_by(user_id=user_id, request_key=key)
        )
        if existing is not None:
            return validate_replay(existing, digest)
        active = await db.scalar(
            select(CheckoutIntent.id)
            .where(
                CheckoutIntent.user_id == user_id,
                CheckoutIntent.state.not_in(TERMINAL_STATES),
                CheckoutIntent.state != "refund_pending",
            )
            .limit(1)
        )
        if active is not None:
            raise OrderError(409, "PAYMENT_IN_PROGRESS", "An earlier checkout is still open")
        if total > CARD_MAX_AMOUNT:
            raise OrderError(422, "TOTAL_TOO_LARGE", "Order total exceeds the card payment limit")
        if 0 < total < CARD_MIN_AMOUNT:
            raise OrderError(422, "TOTAL_TOO_SMALL", "Card payments start at one ruble")
        if total != body.expected_total_amount:
            raise OrderError(
                409, "PRICE_CHANGED", "Confirm the current server total", total_amount=total
            )
        if card_id is not None:
            await owned_card(db, user_id, shop_id, card_id)
        stocked = await reserve_stock(db, {line.menu_item_id: line.quantity for line in body.items})
        slot, start, end = await reserve_booking(db, body)
        if slot is not None:
            start, end = slot.start_time, slot.end_time
        assert start is not None
        now = datetime.now(UTC)
        if time.monotonic() - started > settings.snapshot_max_age_seconds:
            raise OrderError(503, "SNAPSHOT_EXPIRED", "Menu snapshot expired; retry safely")
        if start <= now:
            raise OrderError(409, "SLOT_CLOSED", "Booking has already started")
        intent = CheckoutIntent(
            user_id=user_id,
            request_key=key,
            fingerprint=digest,
            shop_id=shop_id,
            amount=total,
            slot_id=body.slot_id,
            fulfillment_type=body.fulfillment_type,
            booking_start=start,
            booking_end=end,
            items=[
                {
                    "menu_item_id": str(line.menu_item_id),
                    "quantity": line.quantity,
                    "stock_reserved": line.menu_item_id in stocked,
                    "name_at_moment": dishes[line.menu_item_id].name,
                    "price_at_moment": dishes[line.menu_item_id].price,
                }
                for line in body.items
            ],
            card_id=card_id,
            state="pending",
            created_at=now,
            expires_at=min(start, now + HOLD_LENGTH),
            poll_after=now,
        )
        db.add(intent)
        await db.flush()
        if total == 0:
            await finalize(db, intent)
        return intent


async def release(db: AsyncSession, intent: CheckoutIntent) -> None:
    if intent.released_at is not None or intent.order_id is not None:
        return
    await return_stock(db, order_items(intent))
    if intent.slot_id is None:
        await lock_business_day(db, intent.booking_start.astimezone(MOSCOW).date())
    else:
        slot = await db.get(TimeSlot, intent.slot_id, with_for_update=True)
        assert slot is not None
        slot.current_orders -= 1
    intent.released_at = datetime.now(UTC)


async def finish_booking(db: AsyncSession, intent: CheckoutIntent) -> bool:
    await lock_stock(db, [item.menu_item_id for item in order_items(intent)])
    # Serialize the hold-to-order handoff with new bookings reading the interval.
    if intent.slot_id is None:
        await lock_business_day(db, intent.booking_start.astimezone(MOSCOW).date())
    if intent.released_at is not None or datetime.now(UTC) >= intent.expires_at:
        return False
    await finalize(db, intent)
    return True


def queue_refund(intent: CheckoutIntent) -> None:
    intent.refund_key = uuid4()
    intent.state = "refund_pending"
    intent.poll_after = datetime.now(UTC)


async def save_method(db: AsyncSession, intent: CheckoutIntent, payment: dict[str, Any]) -> None:
    method = payment["payment_method"]
    card = method.get("card")
    if intent.card_id is not None or method.get("saved") is not True or not isinstance(card, dict):
        return
    last4 = card.get("last4")
    if not isinstance(last4, str) or re.fullmatch(r"[0-9]{4}", last4) is None:
        return
    try:
        method_id = provider_id(method.get("id"))
    except OrderError:
        return
    scheme = card.get("card_type")
    await db.execute(
        insert(SavedCard)
        .values(
            user_id=intent.user_id,
            shop_id=intent.shop_id,
            method_fingerprint=hashlib.sha256(method_id.encode()).hexdigest(),
            provider_method=method_id,
            last4=last4,
            scheme=scheme.strip()
            if isinstance(scheme, str) and 0 < len(scheme.strip()) <= 32
            else None,
        )
        .on_conflict_do_nothing(constraint="yookassa_saved_method")
    )


async def apply_payment(
    database: Database, settings: Settings, intent_id: UUID, payment: dict[str, Any]
) -> None:
    async with database.sessions() as db, db.begin():
        await lock_settings(db, settings)
        intent = await db.get(CheckoutIntent, intent_id, with_for_update=True)
        if intent is None or intent.shop_id != settings.yookassa_test_shop_id:
            return
        status = verify_payment(
            payment, intent.id, intent.amount, intent.shop_id, intent.provider_payment
        )
        if intent.state in TERMINAL_STATES or intent.state == "refund_pending":
            return
        intent.provider_payment = provider_id(payment["id"])
        if status == "pending":
            if intent.released_at is not None:
                intent.state = "abandoned"
                intent.poll_after = datetime.now(UTC) + PROVIDER_RETRY
            confirmation = payment.get("confirmation")
            if intent.released_at is None and isinstance(confirmation, dict):
                token = confirmation.get("confirmation_token")
                if isinstance(token, str) and 0 < len(token) <= 256:
                    intent.confirmation_token = token
            return
        intent.confirmation_token = None
        if status == "canceled":
            await release(db, intent)
            intent.state = "canceled"
            intent.poll_after = None
            return
        if status == "succeeded" and await finish_booking(db, intent):
            await save_method(db, intent, payment)
            return
        await release(db, intent)
        queue_refund(intent)


async def apply_refund(
    database: Database, settings: Settings, intent_id: UUID, refund: dict[str, Any]
) -> None:
    async with database.sessions() as db, db.begin():
        await lock_settings(db, settings)
        order_id = await db.scalar(
            select(CheckoutIntent.order_id).where(CheckoutIntent.id == intent_id)
        )
        order = (
            await db.get(Order, order_id, with_for_update=True) if order_id is not None else None
        )
        intent = await db.get(CheckoutIntent, intent_id, with_for_update=True)
        if intent is None or intent.state != "refund_pending":
            return
        refund_id = provider_id(refund.get("id"))
        status = refund.get("status")
        if (
            intent.shop_id != settings.yookassa_test_shop_id
            or intent.provider_refund not in (None, refund_id)
            or refund.get("payment_id") != intent.provider_payment
            or not matches_amount(refund.get("amount"), intent.amount)
            or status not in ("pending", "succeeded", "canceled")
        ):
            raise unavailable()
        intent.provider_refund = refund_id
        if status != "pending":
            intent.state = "refunded" if status == "succeeded" else "refund_failed"
            intent.poll_after = None
            if order is not None:
                order.payment_status = "REFUNDED" if status == "succeeded" else "REFUND_FAILED"


async def advance(
    database: Database, settings: Settings, provider: YooKassa, intent_id: UUID
) -> None:
    method_id = None
    async with database.sessions() as db, db.begin():
        await lock_settings(db, settings)
        intent = await db.get(CheckoutIntent, intent_id, with_for_update=True)
        now = datetime.now(UTC)
        if (
            intent is None
            or intent.shop_id != settings.yookassa_test_shop_id
            or intent.poll_after is None
            or (
                intent.poll_after > now
                and not (intent.state == "pending" and intent.expires_at <= now)
            )
        ):
            return
        intent.poll_after = now + PROVIDER_RETRY
        if intent.state == "refund_pending":
            if intent.refund_started_at is None:
                intent.refund_started_at = now
            elif (
                intent.provider_refund is None
                and now - intent.refund_started_at >= PROVIDER_IDEMPOTENCE_LIMIT
            ):
                intent.poll_after = None
                logger.warning("YooKassa checkout %s needs refund reconciliation", intent.id)
                return
        elif intent.state == "review":
            assert intent.started_at is not None
            if now - intent.started_at >= PROVIDER_IDEMPOTENCE_LIMIT:
                logger.warning("YooKassa checkout %s still needs payment reconciliation", intent.id)
                intent.poll_after = None
                return
            intent.poll_after = now + REVIEW_RETRY
        elif intent.expires_at <= now or intent.state == "abandoned":
            await release(db, intent)
            intent.confirmation_token = None
            if intent.provider_payment is None:
                intent.state = "review" if intent.started_at else "expired"
                intent.poll_after = now + REVIEW_RETRY if intent.started_at else None
                return
            intent.state = "abandoned"
        elif intent.provider_payment is None:
            if not settings.yookassa_test_enabled and intent.started_at is None:
                await release(db, intent)
                intent.state = "canceled"
                intent.poll_after = None
                return
            if intent.card_id is not None:
                try:
                    card = await owned_card(db, intent.user_id, intent.shop_id, intent.card_id)
                except OrderError:
                    await release(db, intent)
                    intent.state = "review" if intent.started_at else "canceled"
                    intent.poll_after = now + REVIEW_RETRY if intent.started_at else None
                    return
                method_id = card.provider_method
            intent.started_at = intent.started_at or now

    if intent.state == "refund_pending":
        assert intent.provider_payment is not None and intent.refund_key is not None
        refund = (
            await provider.get_refund(intent.provider_refund)
            if intent.provider_refund
            else await provider.create_refund(
                intent.refund_key, intent.provider_payment, intent.amount
            )
        )
        await apply_refund(database, settings, intent.id, refund)
        return
    if intent.state == "review":
        assert intent.started_at is not None
        found = await provider.find_payment(
            intent.id,
            intent.started_at - PROVIDER_CLOCK_MARGIN,
            min(intent.expires_at, intent.released_at or intent.expires_at) + PROVIDER_CLOCK_MARGIN,
        )
        if found is not None:
            await apply_payment(database, settings, intent.id, found)
        return
    payment = (
        await provider.get_payment(intent.provider_payment)
        if intent.provider_payment
        else await provider.create_payment(intent.id, intent.amount, method_id)
    )
    await apply_payment(database, settings, intent.id, payment)


async def due_checkouts(database: Database, shop: str) -> list[UUID]:
    async with database.sessions() as db:
        return list(
            await db.scalars(
                select(CheckoutIntent.id)
                .where(
                    CheckoutIntent.shop_id == shop,
                    or_(
                        CheckoutIntent.poll_after <= datetime.now(UTC),
                        (CheckoutIntent.state == "pending")
                        & (CheckoutIntent.expires_at <= datetime.now(UTC)),
                    ),
                )
                .order_by(CheckoutIntent.poll_after)
                .limit(30)
            )
        )
