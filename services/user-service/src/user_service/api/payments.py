import asyncio
import hmac
import logging
from datetime import UTC, datetime, timedelta
from typing import Annotated
from uuid import UUID

import httpx
from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from user_service.config import Settings
from user_service.domain.users import Role
from user_service.infrastructure.database import Database
from user_service.infrastructure.models import TelegramPaymentReceipt, User

router = APIRouter(prefix="/internal/v1/payments", include_in_schema=False)
logger = logging.getLogger(__name__)
PAYLOAD_PREFIX = "mai-topup-v1:"
# The Bot API puts its credential in the request path.
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)


class InvoiceInput(BaseModel):
    user_id: UUID
    amount: int = Field(strict=True, ge=10_000, le=500_000)
    invoice_payload: str = Field(pattern=r"^mai-topup-v1:[0-9a-f]{32}$")


class PaymentFields(BaseModel):
    model_config = ConfigDict(strict=True)
    invoice_payload: str = Field(min_length=1, max_length=128)
    currency: str = Field(min_length=3, max_length=3)
    total_amount: int = Field(gt=0, le=2**31 - 1)

    def order_payload(self, user_id: UUID) -> dict[str, str | int]:
        return {
            "user_id": str(user_id),
            "invoice_payload": self.invoice_payload,
            "amount": self.total_amount,
            "currency": self.currency,
        }


class PaymentSender(BaseModel):
    id: int = Field(strict=True, gt=0, le=2**63 - 1)


class PreCheckoutQuery(PaymentFields):
    id: str = Field(min_length=1, max_length=256)
    sender: PaymentSender = Field(alias="from")


class SuccessfulPayment(PaymentFields):
    telegram_payment_charge_id: str = Field(min_length=1, max_length=256)
    provider_payment_charge_id: str = Field(min_length=1, max_length=256)


class PaymentGateway:
    def __init__(
        self, settings: Settings, http: httpx.AsyncClient, telegram_http: httpx.AsyncClient
    ) -> None:
        self.settings = settings
        self.http = http
        self.telegram_http = telegram_http

    async def bot_call(self, method: str, body: dict[str, object]) -> object:
        token = self.settings.telegram_bot_token
        if not token or not token.get_secret_value():
            raise HTTPException(503, detail={"code": "TELEGRAM_INVOICE_UNAVAILABLE"})
        try:
            timeout = 5.5 if method == "createInvoiceLink" else 3
            async with asyncio.timeout(timeout):
                response = await self.telegram_http.post(
                    f"https://api.telegram.org/bot{token.get_secret_value()}/{method}",
                    json=body,
                    timeout=timeout,
                )
        except (httpx.RequestError, TimeoutError):
            logger.warning("Telegram Bot API transport failed for %s", method)
            raise HTTPException(503, detail={"code": "TELEGRAM_INVOICE_UNREACHABLE"}) from None

        try:
            result = response.json()
        except ValueError:
            result = None
        if response.is_success and isinstance(result, dict) and result.get("ok") is True:
            return result.get("result")
        rejected = (
            400 <= response.status_code < 500
            and response.status_code != 429
            or response.is_success
            and isinstance(result, dict)
            and result.get("ok") is False
        )
        logger.warning("Telegram Bot API rejected %s (HTTP %s)", method, response.status_code)
        code = "TELEGRAM_INVOICE_REJECTED" if rejected else "TELEGRAM_INVOICE_UNAVAILABLE"
        raise HTTPException(503, detail={"code": code})

    async def order(self, action: str, payload: dict[str, object]) -> httpx.Response:
        secret = self.settings.paymaster_service_secret
        if not secret or not secret.get_secret_value():
            raise HTTPException(503, "Payment service unavailable")
        async with asyncio.timeout(3):
            return await self.http.post(
                f"{self.settings.payment_order_base_url}/internal/v1/payments/{action}",
                headers={"X-MAI-Payments-Key": secret.get_secret_value()},
                json=payload,
            )

    async def answer(self, session: AsyncSession, query: PreCheckoutQuery) -> None:
        approved = False
        if self.settings.paymaster_available and query.invoice_payload.startswith(PAYLOAD_PREFIX):
            try:
                async with asyncio.timeout(4):
                    user_id = await resolve_customer(session, query.sender.id)
                    if user_id is not None:
                        result = await self.order(
                            "pre-checkout",
                            {**query.order_payload(user_id), "query_id": query.id},
                        )
                        approved = result.status_code == 200 and result.json() is True
            except (httpx.HTTPError, TimeoutError, ValueError):
                pass
        body: dict[str, object] = {"pre_checkout_query_id": query.id, "ok": approved}
        if not approved:
            body["error_message"] = (
                "Тестовая оплата недоступна. Вернитесь в приложение и создайте новый счёт."
            )
        if await self.bot_call("answerPreCheckoutQuery", body) is not True:
            raise HTTPException(503, "Telegram did not accept the checkout answer")


async def resolve_customer(session: AsyncSession, telegram_id: int | None) -> UUID | None:
    if telegram_id is None:
        return None
    user_id: UUID | None = await session.scalar(
        select(User.id).where(
            User.telegram_id == telegram_id,
            User.role == Role.CLIENT,
        )
    )
    return user_id


@router.post("/invoice")
async def invoice(
    request: Request,
    body: InvoiceInput,
    key: Annotated[str, Header(alias="X-MAI-Payments-Key")] = "",
) -> str:
    gateway: PaymentGateway = request.app.state.payments
    settings = gateway.settings
    secret = settings.paymaster_service_secret
    if not secret or not hmac.compare_digest(secret.get_secret_value().encode(), key.encode()):
        raise HTTPException(401, "Payment service authentication required")
    provider = settings.telegram_payment_provider_token
    if not settings.paymaster_available or provider is None:
        raise HTTPException(403, "PayMaster test payments are disabled")
    database = request.app.state.database
    if database is None:
        raise HTTPException(503, "Database is unavailable")
    async with database.sessions() as session:
        account = await session.get(User, body.user_id)
        if account is None or account.telegram_id is None or account.role != Role.CLIENT:
            raise HTTPException(422, "A Telegram customer account is required")
    result = await gateway.bot_call(
        "createInvoiceLink",
        {
            "title": "МАИ.Еда — тестовый баланс",
            "description": "Тестовые заказы еды. Реальные деньги не списываются.",
            "payload": body.invoice_payload,
            "provider_token": provider.get_secret_value(),
            "currency": "RUB",
            "prices": [{"label": "Тестовое пополнение", "amount": body.amount}],
        },
    )
    if not isinstance(result, str):
        raise HTTPException(503, "Telegram did not return an invoice link")
    return result


async def queue_payment(
    session: AsyncSession,
    update_id: int,
    sender_id: int | None,
    payment: SuccessfulPayment,
) -> None:
    if not payment.invoice_payload.startswith(PAYLOAD_PREFIX):
        return
    user_id = await resolve_customer(session, sender_id)
    if user_id is None:
        logger.warning("Unmatched Telegram payment sender for update %d", update_id)
        return
    session.add(
        TelegramPaymentReceipt(
            update_id=update_id,
            payload={
                **payment.order_payload(user_id),
                "telegram_charge_id": payment.telegram_payment_charge_id,
                "provider_charge_id": payment.provider_payment_charge_id,
            },
        )
    )


async def deliver_payment(database: Database, gateway: PaymentGateway) -> bool:
    async with database.sessions() as session, session.begin():
        receipt = await session.scalar(
            select(TelegramPaymentReceipt)
            .where(
                TelegramPaymentReceipt.outcome.is_(None),
                TelegramPaymentReceipt.retry_at <= datetime.now(UTC),
            )
            .order_by(TelegramPaymentReceipt.retry_at, TelegramPaymentReceipt.update_id)
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        if receipt is None:
            return False
        try:
            response = await gateway.order("successful", receipt.payload)
            if response.status_code == 204:
                receipt.outcome = "DELIVERED"
                receipt.payload = {}
                return True
            if response.status_code in (409, 422):
                logger.warning(
                    "Telegram payment rejected by Order Service, update %d", receipt.update_id
                )
                receipt.outcome = "REJECTED"
                return True
        except (httpx.HTTPError, TimeoutError, HTTPException):
            pass
        receipt.attempts += 1
        receipt.retry_at = datetime.now(UTC) + timedelta(
            seconds=min(2 ** min(receipt.attempts, 8), 300)
        )
        return True


async def run_payment_receipts(database: Database, gateway: PaymentGateway) -> None:
    while True:
        try:
            if await deliver_payment(database, gateway):
                continue
        except Exception as error:
            logger.warning(
                "Telegram payment receipt worker retrying after %s", type(error).__name__
            )
        await asyncio.sleep(1)
