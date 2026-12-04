import hashlib
import hmac
import json
import time
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr
from sqlalchemy import select

from user_service.api.payments import deliver_payment
from user_service.infrastructure.models import TelegramPaymentReceipt

pytestmark = pytest.mark.integration
BOT = "123456:" + "s" * 20
PROVIDER = "123456:TEST:" + "t" * 20
SERVICE_KEY = "a" * 64
HOOK = "/internal/v1/telegram/webhook"
HEADER = {"X-Telegram-Bot-Api-Secret-Token": "integration-only-webhook-secret"}
TELEGRAM_ID = 765400001


def customer(client):
    fields = {
        "auth_date": str(int(time.time())),
        "user": json.dumps({"id": TELEGRAM_ID, "first_name": "Test"}),
    }
    message = "\n".join(f"{key}={fields[key]}" for key in sorted(fields))
    secret = hmac.digest(b"WebAppData", BOT.encode(), "sha256")
    signature = hmac.new(secret, message.encode(), hashlib.sha256).hexdigest()
    response = client.post(
        "/auth/telegram",
        headers={"Origin": "https://testserver"},
        json={"init_data": urlencode({**fields, "hash": signature})},
    )
    assert response.status_code == 200, response.text
    return response.json()["user"]["id"]


@pytest.fixture
def gateway(integration_client, monkeypatch):
    app = integration_client.app
    gateway = app.state.payments
    gateway.settings.paymaster_test_enabled = True
    gateway.settings.telegram_bot_token = SecretStr(BOT)
    gateway.settings.telegram_payment_provider_token = SecretStr(PROVIDER)
    gateway.settings.paymaster_service_secret = SecretStr(SERVICE_KEY)

    class Stub:
        calls = []
        order_status = 204

        async def post(self, url, *, json, headers=None, timeout=None):
            method = url.rsplit("/", 1)[1]
            self.calls.append((method, json, headers))
            request = httpx.Request("POST", url)
            if method == "createInvoiceLink":
                return httpx.Response(
                    200, json={"ok": True, "result": "https://t.me/$test"}, request=request
                )
            if method == "answerPreCheckoutQuery":
                return httpx.Response(200, json={"ok": True, "result": True}, request=request)
            if method == "pre-checkout":
                return httpx.Response(200, json=True, request=request)
            assert method == "successful"
            return httpx.Response(self.order_status, request=request)

    stub = Stub()
    monkeypatch.setattr(gateway.http, "post", stub.post)
    monkeypatch.setattr(gateway.telegram_http, "post", stub.post)
    return gateway, stub


def test_invoice_query_and_webhook_authentication(integration_client, gateway):
    client = integration_client
    service, stub = gateway
    user = customer(client)
    payload = "mai-topup-v1:" + uuid4().hex
    invoice = "/internal/v1/payments/invoice"
    body = {"user_id": user, "invoice_payload": payload, "amount": 30000}
    key = {"X-MAI-Payments-Key": SERVICE_KEY}
    assert client.post(invoice, json=body).status_code == 401
    assert client.post(invoice, json=body, headers=key).json() == "https://t.me/$test"
    assert stub.calls[-1][1]["provider_token"] == PROVIDER
    assert stub.calls[-1][1]["prices"][0]["amount"] == 30000
    query = {
        "update_id": 1,
        "pre_checkout_query": {
            "id": "query",
            "from": {"id": TELEGRAM_ID},
            "invoice_payload": payload,
            "currency": "RUB",
            "total_amount": 30000,
        },
    }
    assert client.post(HOOK, json=query).status_code == 403
    assert client.post(HOOK, json=query, headers=HEADER).status_code == 204
    assert client.post(HOOK, json=query, headers=HEADER).status_code == 204
    assert len(stub.calls) == 3
    assert stub.calls[-2][1]["user_id"] == user
    assert stub.calls[-2][2] == key
    assert stub.calls[-1][1] == {"pre_checkout_query_id": "query", "ok": True}

    service.settings.telegram_payment_provider_token = SecretStr(
        PROVIDER.replace(":TEST:", ":LIVE:")
    )
    assert client.post(invoice, json=body, headers=key).status_code == 403
    assert client.post(HOOK, json={**query, "update_id": 2}, headers=HEADER).status_code == 204
    assert stub.calls[-1][1]["ok"] is False
    assert stub.calls[-1][0] == "answerPreCheckoutQuery"


def test_success_is_durable_when_order_is_down(integration_client, gateway):
    client = integration_client
    service, stub = gateway
    user = customer(client)
    update = {
        "update_id": 123,
        "message": {
            "chat": {"id": TELEGRAM_ID, "type": "private"},
            "from": {"id": TELEGRAM_ID},
            "date": int(time.time()),
            "successful_payment": {
                "currency": "RUB",
                "total_amount": 30000,
                "invoice_payload": "mai-topup-v1:" + uuid4().hex,
                "telegram_payment_charge_id": "telegram-test",
                "provider_payment_charge_id": "provider-test",
            },
        },
    }
    assert client.post(HOOK, json=update, headers=HEADER).status_code == 204
    assert client.post(HOOK, json=update, headers=HEADER).status_code == 204
    assert stub.calls == []
    db = client.app.state.database
    stub.order_status = 503
    assert client.portal.call(deliver_payment, db, service)
    assert stub.calls[-1][1]["user_id"] == user

    async def ready_retry():
        async with db.sessions() as session, session.begin():
            row = (await session.scalars(select(TelegramPaymentReceipt))).one()
            assert row.attempts == 1 and row.outcome is None
            assert row.payload["telegram_charge_id"] == "telegram-test"
            row.retry_at = datetime.now(UTC) - timedelta(seconds=1)

    client.portal.call(ready_retry)
    stub.order_status = 204
    assert client.portal.call(deliver_payment, db, service)
    assert not client.portal.call(deliver_payment, db, service)
