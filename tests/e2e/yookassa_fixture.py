"""Install a fake YooKassa API only inside the disposable release test's Order container."""

from typing import Any
from uuid import UUID, uuid4

from fastapi import FastAPI
from order_service.config import Settings
from order_service.infrastructure.yookassa import YooKassa
from order_service.main import create_app

SHOP = "100500"
payments: dict[str, dict[str, Any]] = {}


async def request(
    self: YooKassa,
    method: str,
    path: str,
    *,
    key: UUID | None = None,
    payload: dict[str, Any] | None = None,
    params: dict[str, str] | None = None,
) -> dict[str, Any]:
    if method == "POST" and path == "/v3/payments":
        assert key is not None and payload is not None
        payment_id = str(key)
        saved_method = payload.get("payment_method_id")
        if saved_method is None:
            assert payload["confirmation"]["type"] == "embedded"
            assert "save_payment_method" not in payload
        return payments.setdefault(
            payment_id,
            {
                "id": payment_id,
                "test": True,
                "recipient": {"account_id": SHOP},
                "status": "succeeded" if saved_method else "pending",
                "paid": bool(saved_method),
                "amount": payload["amount"],
                "metadata": payload["metadata"],
                "confirmation": {"type": "embedded", "confirmation_token": "fixture-token"},
                "payment_method": {
                    "type": "bank_card",
                    "id": saved_method or str(uuid4()),
                    "saved": True,
                    "card": {"last4": "7812", "card_type": "Mir"},
                },
            },
        )
    if method == "GET" and path.startswith("/v3/payments/"):
        payment = payments[path.rsplit("/", 1)[-1]]
        payment.update(status="succeeded", paid=True)
        return payment
    if method == "POST" and path == "/v3/refunds":
        assert key is not None and payload is not None and payload["payment_id"] in payments
        return {"id": str(key), "status": "succeeded", **payload}
    raise AssertionError("Unexpected fake YooKassa operation")


def create_fixture_app() -> FastAPI:
    settings = Settings()
    if settings.yookassa_test_enabled:
        assert settings.yookassa_test_shop_id == SHOP
        assert settings.yookassa_test_secret is not None
        assert settings.yookassa_test_secret.get_secret_value() == "test_synthetic_release"
    YooKassa.request = request
    return create_app(settings)
