from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import httpx
import pytest
from conftest import auth
from pydantic import SecretStr
from test_order_integration import db_query, prepare, submit

pytestmark = pytest.mark.integration
ROOT = "/wallet/topups"
PRE = "/internal/v1/payments/pre-checkout"
SETTLE = "/internal/v1/payments/successful"
KEY = {"X-MAI-Payments-Key": "a" * 64}
URL = "https://t.me/$test-invoice"


@pytest.fixture
def payment_client(integration_client):
    settings = integration_client.app.state.settings
    settings.demo_payments_enabled = settings.paymaster_test_enabled = True
    settings.paymaster_service_secret = SecretStr(KEY["X-MAI-Payments-Key"])
    return integration_client


def open_invoice(client, private, monkeypatch):
    user_id = uuid4()
    owner = auth(private, user_id=user_id)
    request = {**owner, "Idempotency-Key": str(uuid4())}
    called = []

    async def invoice(path, *, json, headers):
        assert path == "/internal/v1/payments/invoice" and headers == KEY
        called.append(json)
        return httpx.Response(200, json=URL, request=httpx.Request("POST", "http://test"))

    monkeypatch.setattr(client.app.state.payments_http, "post", invoice)
    first = client.post(ROOT, json={"amount": 30000}, headers=request)
    assert first.status_code == 201, first.text
    assert first.json()["invoice_url"] == URL and first.json()["status"] == "PENDING"
    assert client.post(ROOT, json={"amount": 30000}, headers=request).json() == first.json()
    assert client.post(ROOT, json={"amount": 40000}, headers=request).status_code == 409
    assert len(called) == 1 and called[0]["user_id"] == str(user_id)
    event = {**called[0], "currency": "RUB"}
    return owner, first.json()["id"], event


def test_invoice_owner_amount_mode_and_precheckout(payment_client, auth_keys, monkeypatch):
    client = payment_client
    owner, payment_id, event = open_invoice(client, auth_keys[0], monkeypatch)
    another = auth(auth_keys[0])
    assert client.get(ROOT, headers=another).json() == []
    assert client.get(f"{ROOT}/{payment_id}", headers=another).status_code == 404
    assert client.get(ROOT, headers=owner).json()[0]["id"] == payment_id
    assert client.get(ROOT, headers=auth(auth_keys[0], "ADMIN")).status_code == 403
    assert client.get(f"{ROOT}/{payment_id}", headers=owner).headers["cache-control"] == "no-store"
    query = {**event, "query_id": "test-pre"}
    assert client.post(PRE, json=query).status_code == 401
    for change in (
        {"user_id": str(uuid4())},
        {"amount": 40000},
        {"currency": "USD"},
        {"invoice_payload": "mai-topup-v1:" + uuid4().hex},
    ):
        assert client.post(PRE, json={**query, **change}, headers=KEY).json() is False
    assert client.post(PRE, json=query, headers=KEY).json() is True
    assert client.post(PRE, json=query, headers=KEY).json() is True
    assert client.post(PRE, json={**query, "query_id": "new"}, headers=KEY).json() is False
    client.app.state.settings.paymaster_test_enabled = False
    assert client.post(PRE, json=query, headers=KEY).json() is False
    assert (
        client.post(
            ROOT,
            json={"amount": 30000},
            headers={
                **owner,
                "Idempotency-Key": str(uuid4()),
            },
        ).status_code
        == 403
    )
    assert client.get("/wallet", headers=owner).json()["balance"] == 0


def test_settlement_is_atomic_concurrent_and_checkout_can_spend_and_refund(
    payment_client,
    integration_settings,
    auth_keys,
    monkeypatch,
):
    client = payment_client
    owner, payment_id, event = open_invoice(client, auth_keys[0], monkeypatch)
    success = {
        **event,
        "telegram_charge_id": "telegram-test",
        "provider_charge_id": "provider-test",
    }
    assert client.post(SETTLE, json=success, headers=KEY).status_code == 422
    assert client.post(PRE, json={**event, "query_id": "test-pre"}, headers=KEY).json() is True

    db_query(
        integration_settings,
        "ALTER TABLE demo_ledger ADD CONSTRAINT fail_topup CHECK (false) NOT VALID",
    )
    try:
        assert client.post(SETTLE, json=success, headers=KEY).status_code == 503
        assert client.get("/wallet", headers=owner).json()["balance"] == 0
        assert client.get(f"{ROOT}/{payment_id}", headers=owner).json()["status"] == "PENDING"
    finally:
        db_query(integration_settings, "ALTER TABLE demo_ledger DROP CONSTRAINT fail_topup")

    with ThreadPoolExecutor(max_workers=4) as pool:
        statuses = list(
            pool.map(lambda _: client.post(SETTLE, json=success, headers=KEY).status_code, range(4))
        )
    assert statuses == [204] * 4
    assert client.get("/wallet", headers=owner).json()["balance"] == 30000
    assert client.get(f"{ROOT}/{payment_id}", headers=owner).json()["status"] == "PAID"
    assert (
        client.post(
            SETTLE, json={**success, "telegram_charge_id": "different"}, headers=KEY
        ).status_code
        == 409
    )
    _, _, different = open_invoice(client, auth_keys[0], monkeypatch)
    assert client.post(PRE, json={**different, "query_id": "other"}, headers=KEY).json() is True
    duplicated = {**success, **different}
    assert client.post(SETTLE, json=duplicated, headers=KEY).status_code == 409

    _, body, _ = prepare(client, auth_keys[0])
    order = submit(client, body, owner)
    assert order.status_code == 201, order.text
    assert client.get("/wallet", headers=owner).json()["balance"] == 6000
    result = client.post(
        f"/{order.json()['id']}/cancel", json={"expected_version": 1}, headers=owner
    )
    assert result.status_code == 200, result.text
    assert client.get("/wallet", headers=owner).json()["balance"] == 30000
    assert db_query(integration_settings, "SELECT kind FROM demo_ledger ORDER BY created_at") == [
        {"kind": "TOPUP"},
        {"kind": "DEBIT"},
        {"kind": "REFUND"},
    ]


def test_resume_existing_invoice_after_telegram_outage(payment_client, auth_keys, monkeypatch):
    client = payment_client
    user_id = uuid4()
    owner = auth(auth_keys[0], user_id=user_id)
    headers = {**owner, "Idempotency-Key": str(uuid4())}
    request = httpx.Request("POST", "http://test")
    attempts = []
    recovered = False

    async def invoice(path, *, json, headers):
        attempts.append(json)
        if not recovered:
            return httpx.Response(
                503,
                json={"detail": {"code": "TELEGRAM_INVOICE_UNREACHABLE"}},
                request=request,
            )
        return httpx.Response(200, json=URL, request=request)

    monkeypatch.setattr(client.app.state.payments_http, "post", invoice)
    failed = client.post(ROOT, headers=headers, json={"amount": 30000})
    assert failed.status_code == 503
    assert failed.json()["detail"]["code"] == "TELEGRAM_INVOICE_UNREACHABLE"
    history = client.get(ROOT, headers=owner).json()
    assert len(history) == 1 and history[0]["invoice_state"] == "UNISSUED"
    endpoint = f"{ROOT}/{history[0]['id']}/invoice"
    assert client.post(endpoint, headers=auth(auth_keys[0])).status_code == 404

    recovered = True
    resumed = client.post(endpoint, headers=owner)
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["id"] == history[0]["id"]
    assert resumed.json()["invoice_state"] == "OPEN" and resumed.json()["invoice_url"] == URL
    assert client.post(endpoint, headers=owner).json() == resumed.json()
    assert client.post(ROOT, headers=headers, json={"amount": 30000}).json() == resumed.json()
    assert len(attempts) == 2 and attempts[0] == attempts[1]

    precheckout = {**attempts[-1], "currency": "RUB", "query_id": "same-invoice"}
    assert client.post(PRE, json=precheckout, headers=KEY).json() is True
    pending = client.post(endpoint, headers=owner).json()
    assert pending["invoice_state"] == "CONFIRMING" and pending["invoice_url"] is None
    assert client.get("/wallet", headers=owner).json()["balance"] == 0
