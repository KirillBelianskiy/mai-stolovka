"""YooKassa objects used by the TEST checkout, with a fixed API origin."""

from datetime import datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

import httpx

from order_service.domain.orders import OrderError

API_ORIGIN = "https://api.yookassa.ru"
CARD_MIN_AMOUNT = 100
CARD_MAX_AMOUNT = 35_000_000


def unavailable() -> OrderError:
    return OrderError(503, "PAYMENT_PROVIDER_UNAVAILABLE", "Could not verify the payment")


def provider_id(value: object) -> str:
    if isinstance(value, str):
        try:
            if str(UUID(value)) == value:
                return value
        except ValueError:
            pass
    raise unavailable()


def rubles(kopecks: int) -> dict[str, str]:
    return {"value": f"{Decimal(kopecks) / 100:.2f}", "currency": "RUB"}


def matches_amount(value: object, kopecks: int) -> bool:
    return value == rubles(kopecks)


def verify_payment(
    payment: dict[str, Any],
    checkout_id: UUID,
    amount: int,
    shop_id: str,
    expected_id: str | None,
) -> str:
    payment_id = provider_id(payment.get("id"))
    metadata = payment.get("metadata")
    recipient = payment.get("recipient")
    status = payment.get("status")
    if (
        (expected_id is not None and expected_id != payment_id)
        or payment.get("test") is not True
        or not matches_amount(payment.get("amount"), amount)
        or not isinstance(recipient, dict)
        or recipient.get("account_id") != shop_id
        or not isinstance(metadata, dict)
        or metadata.get("checkout_id") != str(checkout_id)
        or status not in ("pending", "succeeded", "canceled")
    ):
        raise unavailable()
    if status == "succeeded":
        method = payment.get("payment_method")
        if payment.get("paid") is not True or not isinstance(method, dict):
            raise unavailable()
        card = method.get("card")
        if method.get("type") != "bank_card" or (
            isinstance(card, dict) and card.get("source") == "mir_pay"
        ):
            return "unsupported"
    assert isinstance(status, str)
    return status


class YooKassa:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def request(
        self,
        method: str,
        path: str,
        *,
        key: UUID | None = None,
        payload: dict[str, Any] | None = None,
        params: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        try:
            response = await self.http.request(
                method,
                path,
                headers={"Idempotence-Key": str(key)} if key is not None else None,
                json=payload,
                params=params,
            )
            response.raise_for_status()
            value = response.json()
        except (httpx.HTTPError, ValueError):
            # Provider errors can contain payment data. Keep the public and logged error generic.
            raise unavailable() from None
        if not isinstance(value, dict):
            raise unavailable()
        return value

    async def create_payment(
        self, checkout_id: UUID, amount: int, method_id: str | None
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "amount": rubles(amount),
            "capture": True,
            "metadata": {"checkout_id": str(checkout_id)},
        }
        if method_id is None:
            payload["confirmation"] = {"type": "embedded"}
        else:
            payload["payment_method_id"] = method_id
        return await self.request("POST", "/v3/payments", key=checkout_id, payload=payload)

    async def get_payment(self, payment_id: str) -> dict[str, Any]:
        return await self.request("GET", f"/v3/payments/{provider_id(payment_id)}")

    async def find_payment(
        self, checkout_id: UUID, since: datetime, until: datetime
    ) -> dict[str, Any] | None:
        params = {
            "created_at.gte": since.isoformat(),
            "created_at.lte": until.isoformat(),
            "limit": "100",
        }
        # A TEST merchant normally has few payments in this window. Keep each scan bounded.
        for _ in range(5):
            page = await self.request("GET", "/v3/payments", params=params)
            items = page.get("items")
            if not isinstance(items, list):
                raise unavailable()
            for item in items:
                metadata = item.get("metadata") if isinstance(item, dict) else None
                if isinstance(metadata, dict) and metadata.get("checkout_id") == str(checkout_id):
                    return await self.get_payment(provider_id(item.get("id")))
            cursor = page.get("next_cursor")
            if not isinstance(cursor, str) or not cursor:
                return None
            params["cursor"] = cursor
        return None

    async def create_refund(self, key: UUID, payment_id: str, amount: int) -> dict[str, Any]:
        return await self.request(
            "POST",
            "/v3/refunds",
            key=key,
            payload={"payment_id": provider_id(payment_id), "amount": rubles(amount)},
        )

    async def get_refund(self, refund_id: str) -> dict[str, Any]:
        return await self.request("GET", f"/v3/refunds/{provider_id(refund_id)}")
