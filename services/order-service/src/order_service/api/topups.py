import asyncio
import hmac
from datetime import UTC, datetime
from typing import Annotated
from uuid import UUID, uuid4

import httpx
from fastapi import APIRouter, Header, HTTPException, Query, Request, Response
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError

from order_service.api.dependencies import Claims, Session
from order_service.application.service import lock_settings
from order_service.application.topups import (
    PreCheckout,
    SuccessfulPayment,
    TopupInput,
    TopupInvoice,
    TopupRead,
    approve_checkout,
    settle_payment,
    valid_invoice_link,
)
from order_service.infrastructure.models import WalletTopup
from order_service.infrastructure.tokens import AccessClaims

router = APIRouter(prefix="/wallet/topups", tags=["PayMaster test"])
internal = APIRouter(prefix="/internal/v1/payments", include_in_schema=False)


def client_only(claims: AccessClaims, response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    if claims.role != "CLIENT":
        raise HTTPException(403, "Customer role required")


def authenticate_payment_service(request: Request, key: str) -> None:
    secret = request.app.state.settings.paymaster_service_secret
    if secret is None or not secret.get_secret_value():
        raise HTTPException(503, "Payment service is not configured")
    if not hmac.compare_digest(key.encode(), secret.get_secret_value().encode()):
        raise HTTPException(401, "Payment service authentication required")


INVOICE_ERROR_CODES = {
    "TELEGRAM_INVOICE_UNAVAILABLE",
    "TELEGRAM_INVOICE_UNREACHABLE",
    "TELEGRAM_INVOICE_REJECTED",
}


def require_test_payments(request: Request) -> None:
    if not request.app.state.settings.paymaster_available:
        raise HTTPException(403, detail={"code": "TEST_PAYMENTS_DISABLED"})


async def current_invoice(request: Request, payment: WalletTopup) -> TopupInvoice:
    if payment.invoice_state in {"PAID", "CONFIRMING"}:
        return TopupInvoice.model_validate(payment).model_copy(update={"invoice_url": None})
    if payment.invoice_state == "EXPIRED":
        raise HTTPException(409, detail={"code": "INVOICE_EXPIRED"})
    if payment.invoice_url is None:
        settings = request.app.state.settings
        code = "TELEGRAM_INVOICE_UNAVAILABLE"
        try:
            async with asyncio.timeout(8):
                result: httpx.Response = await request.app.state.payments_http.post(
                    "/internal/v1/payments/invoice",
                    headers={
                        "X-MAI-Payments-Key": settings.paymaster_service_secret.get_secret_value()
                    },
                    json={
                        "user_id": str(payment.user_id),
                        "amount": payment.amount,
                        "invoice_payload": payment.invoice_payload,
                    },
                )
            if result.status_code == 422:
                raise HTTPException(422, detail={"code": "TELEGRAM_ACCOUNT_REQUIRED"})
            if result.status_code == 503:
                error = result.json()
                detail = error.get("detail") if isinstance(error, dict) else None
                kind = detail.get("code") if isinstance(detail, dict) else None
                if isinstance(kind, str) and kind in INVOICE_ERROR_CODES:
                    code = kind
            result.raise_for_status()
            url = result.json()
        except (httpx.HTTPError, TimeoutError, ValueError):
            raise HTTPException(503, detail={"code": code}) from None
        if not valid_invoice_link(url) or len(url) > 256:
            raise HTTPException(503, detail={"code": "TELEGRAM_INVOICE_UNAVAILABLE"})
        payment.invoice_url = url
        payment.updated_at = datetime.now(UTC)
    return TopupInvoice.model_validate(payment)


@router.post("", response_model=TopupInvoice, status_code=201)
async def create_topup(
    request: Request,
    response: Response,
    claims: Claims,
    db: Session,
    body: TopupInput,
    idempotency_key: Annotated[UUID, Header(alias="Idempotency-Key")],
) -> TopupInvoice:
    client_only(claims, response)
    require_test_payments(request)
    settings = request.app.state.settings
    payment_id = uuid4()
    async with db.begin():
        await lock_settings(db, settings)
        await db.execute(
            insert(WalletTopup)
            .values(
                id=payment_id,
                user_id=claims.sub,
                amount=body.amount,
                invoice_payload=f"mai-topup-v1:{payment_id.hex}",
                idempotency_key=idempotency_key,
            )
            .on_conflict_do_nothing(constraint="wallet_topup_client_key")
        )
    # Lock only this invoice during the bounded API call. A retry always uses the same payload.
    async with db.begin():
        await lock_settings(db, settings)
        payment = await db.scalar(
            select(WalletTopup)
            .where(
                WalletTopup.user_id == claims.sub,
                WalletTopup.idempotency_key == idempotency_key,
            )
            .with_for_update()
        )
        assert payment is not None
        if payment.amount != body.amount:
            raise HTTPException(409, "Idempotency key was already used for a different sum")
        return await current_invoice(request, payment)


@router.post("/{payment_id}/invoice", response_model=TopupInvoice)
async def resume_topup(
    payment_id: UUID, request: Request, response: Response, claims: Claims, db: Session
) -> TopupInvoice:
    client_only(claims, response)
    require_test_payments(request)
    async with db.begin():
        await lock_settings(db, request.app.state.settings)
        payment = await db.scalar(
            select(WalletTopup)
            .where(WalletTopup.id == payment_id, WalletTopup.user_id == claims.sub)
            .with_for_update()
        )
        if payment is None:
            raise HTTPException(404, "Payment not found")
        return await current_invoice(request, payment)


@router.get("", response_model=list[TopupRead])
async def list_topups(
    claims: Claims,
    db: Session,
    response: Response,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
    offset: Annotated[int, Query(ge=0, le=10_000)] = 0,
) -> list[TopupRead]:
    client_only(claims, response)
    rows = await db.scalars(
        select(WalletTopup)
        .where(WalletTopup.user_id == claims.sub)
        .order_by(WalletTopup.created_at.desc(), WalletTopup.id.desc())
        .offset(offset)
        .limit(limit)
    )
    return [TopupRead.model_validate(row) for row in rows]


@router.get("/{payment_id}", response_model=TopupRead)
async def own_topup(payment_id: UUID, claims: Claims, db: Session, response: Response) -> TopupRead:
    client_only(claims, response)
    payment = await db.scalar(
        select(WalletTopup).where(
            WalletTopup.id == payment_id,
            WalletTopup.user_id == claims.sub,
        )
    )
    if payment is None:
        raise HTTPException(404, "Payment not found")
    return TopupRead.model_validate(payment)


@internal.post("/pre-checkout")
async def pre_checkout(
    body: PreCheckout,
    request: Request,
    db: Session,
    key: Annotated[str, Header(alias="X-MAI-Payments-Key")] = "",
) -> bool:
    authenticate_payment_service(request, key)
    settings = request.app.state.settings
    if not settings.paymaster_available:
        return False
    async with db.begin():
        await lock_settings(db, settings)
        return await approve_checkout(db, body)


@internal.post("/successful", status_code=204)
async def successful(
    body: SuccessfulPayment,
    request: Request,
    db: Session,
    key: Annotated[str, Header(alias="X-MAI-Payments-Key")] = "",
) -> Response:
    authenticate_payment_service(request, key)
    try:
        async with db.begin():
            await lock_settings(db, request.app.state.settings)
            await settle_payment(db, body)
    except IntegrityError as error:
        if getattr(error.orig, "sqlstate", None) != "23505":
            raise
        raise HTTPException(409, "Payment charge already used") from None
    return Response(status_code=204)
