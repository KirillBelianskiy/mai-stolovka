import re
from datetime import UTC, datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from order_service.application.schemas import MAX_INTEGER
from order_service.application.wallet import lock_wallet, reserved_credits
from order_service.domain.orders import OrderError
from order_service.infrastructure.models import DemoLedger, WalletTopup

MIN_AMOUNT = 10_000
MAX_AMOUNT = 500_000


class TopupInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    amount: int = Field(strict=True, ge=MIN_AMOUNT, le=MAX_AMOUNT)


class TopupRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: UUID
    amount: int
    currency: str
    provider: str
    status: str
    invoice_state: Literal["PAID", "CONFIRMING", "EXPIRED", "OPEN", "UNISSUED"]
    created_at: datetime
    updated_at: datetime
    paid_at: datetime | None


class TopupInvoice(TopupRead):
    invoice_url: str | None


class PaymentEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: UUID
    invoice_payload: str = Field(pattern=r"^mai-topup-v1:[0-9a-f]{32}$")
    amount: int = Field(strict=True, ge=1, le=MAX_INTEGER)
    currency: str = Field(min_length=3, max_length=3)


class PreCheckout(PaymentEvent):
    query_id: str = Field(min_length=1, max_length=256)


class SuccessfulPayment(PaymentEvent):
    telegram_charge_id: str = Field(min_length=1, max_length=256)
    provider_charge_id: str = Field(min_length=1, max_length=256)


async def payment_for_update(db: AsyncSession, event: PaymentEvent) -> WalletTopup | None:
    payment = await db.scalar(
        select(WalletTopup)
        .where(WalletTopup.invoice_payload == event.invoice_payload)
        .with_for_update()
    )
    if payment and (payment.user_id, payment.amount, payment.currency) == (
        event.user_id,
        event.amount,
        event.currency,
    ):
        return payment
    return None


async def approve_checkout(db: AsyncSession, event: PreCheckout) -> bool:
    payment = await payment_for_update(db, event)
    if payment is None or payment.status != "PENDING":
        return False
    if payment.pre_checkout_query_id is not None:
        return payment.pre_checkout_query_id == event.query_id
    if payment.invoice_state == "EXPIRED":
        return False
    wallet = await lock_wallet(db, payment.user_id)
    if (
        wallet.total_credited + await reserved_credits(db, payment.user_id) + payment.amount
        > MAX_INTEGER
    ):
        return False
    payment.pre_checkout_query_id = event.query_id
    payment.updated_at = datetime.now(UTC)
    return True


async def settle_payment(db: AsyncSession, event: SuccessfulPayment) -> None:
    payment = await payment_for_update(db, event)
    if payment is None or payment.pre_checkout_query_id is None:
        raise OrderError(422, "UNMATCHED_PAYMENT", "Payment does not match an approved invoice")
    if payment.status == "PAID":
        if (payment.telegram_payment_charge_id, payment.provider_payment_charge_id) == (
            event.telegram_charge_id,
            event.provider_charge_id,
        ):
            return
        raise OrderError(409, "CHARGE_CONFLICT", "Invoice was credited with another charge")
    wallet = await lock_wallet(db, payment.user_id)
    wallet.balance += payment.amount
    wallet.total_credited += payment.amount
    db.add(
        DemoLedger(
            user_id=payment.user_id, kind="TOPUP", amount=payment.amount, topup_id=payment.id
        )
    )
    payment.status = "PAID"
    payment.telegram_payment_charge_id = event.telegram_charge_id
    payment.provider_payment_charge_id = event.provider_charge_id
    payment.paid_at = payment.updated_at = datetime.now(UTC)
    await db.flush()


def valid_invoice_link(value: object) -> bool:
    return isinstance(value, str) and bool(
        re.fullmatch(r"https://t\.me/(?:\$|invoice/)[\w=-]+", value, re.ASCII)
    )
