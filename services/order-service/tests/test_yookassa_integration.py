"""Checkout against real PostgreSQL and an in-process fake YooKassa API."""

import json
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import httpx
import pytest
from conftest import FakeMenu, auth
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import select
from test_flexible_booking_integration import setup_template

from order_service.application.checkout import advance
from order_service.config import Settings
from order_service.domain.orders import DishSnapshot
from order_service.infrastructure.checkout_models import CheckoutIntent
from order_service.infrastructure.models import OutboxEvent
from order_service.infrastructure.yookassa import YooKassa
from order_service.main import create_app

pytestmark = pytest.mark.integration
SHOP = "100500"


class FakeProvider:
    def __init__(self) -> None:
        self.payments: dict[str, dict[str, Any]] = {}
        self.refunds: dict[str, dict[str, Any]] = {}
        self.create_count = 0
        self.lose_response = False

    def request(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        object_id = path.rsplit("/", 1)[-1]
        if request.method == "GET":
            if path == "/v3/payments":
                return httpx.Response(200, json={"items": list(self.payments.values())})
            objects = self.payments if "/payments/" in path else self.refunds
            return httpx.Response(200, json=objects[object_id])
        body = json.loads(request.content)
        key = request.headers["Idempotence-Key"]
        if path == "/v3/refunds":
            refund = self.refunds.setdefault(key, {"id": key, "status": "succeeded", **body})
            return httpx.Response(200, json=refund)
        self.create_count += 1
        method = body.get("payment_method_id")
        payment = self.payments.setdefault(
            key,
            {
                "id": key,
                "test": True,
                "recipient": {"account_id": SHOP},
                "status": "succeeded" if method else "pending",
                "paid": bool(method),
                "amount": body["amount"],
                "metadata": body["metadata"],
                "confirmation": {"type": "embedded", "confirmation_token": "fixture-token"},
                "payment_method": {"type": "bank_card", "id": method or str(uuid4())},
            },
        )
        if self.lose_response:
            self.lose_response = False
            raise httpx.ReadTimeout("Lost provider acknowledgement", request=request)
        return httpx.Response(200, json=payment)

    def pay(self, checkout_id: str, *, save: bool) -> dict[str, Any]:
        payment = self.payments[checkout_id]
        payment["status"], payment["paid"] = "succeeded", True
        payment["payment_method"].update(saved=save, card={"last4": "7812", "card_type": "Mir"})
        return payment


@pytest.fixture
def checkout_client(
    integration_settings: Settings,
) -> Iterator[tuple[TestClient, FakeProvider, UUID]]:
    settings = integration_settings.model_copy(
        update={"yookassa_test_enabled": True, "yookassa_test_shop_id": SHOP}
    )
    provider = FakeProvider()
    app = create_app(settings)
    with TestClient(app) as client:
        settings.yookassa_test_secret = SecretStr("test_synthetic")
        http = httpx.AsyncClient(
            base_url="https://api.yookassa.ru", transport=httpx.MockTransport(provider.request)
        )
        app.state.yookassa = YooKassa(http)
        dish_id = uuid4()
        menu = FakeMenu()
        menu.dishes[dish_id] = DishSnapshot(dish_id, "Soup", 40503)
        app.state.menu = menu
        try:
            yield client, provider, dish_id
        finally:
            assert client.portal is not None
            client.portal.call(http.aclose)


def slot(client: TestClient, private: bytes) -> str:
    start = datetime.now(UTC) + timedelta(hours=1)
    response = client.post(
        "/slots",
        headers=auth(private, "ADMIN"),
        json={
            "start_time": start.isoformat(),
            "end_time": (start + timedelta(minutes=30)).isoformat(),
            "capacity": 1,
        },
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def start(
    client: TestClient,
    customer: dict[str, str],
    slot_id: str,
    dish: UUID,
    key: str,
    card: str | None = None,
    total: int = 40503,
) -> httpx.Response:
    return client.post(
        "/checkout",
        headers={**customer, "Idempotency-Key": key},
        json={
            "order": {
                "slot_id": slot_id,
                "expected_total_amount": total,
                "items": [{"menu_item_id": str(dish), "quantity": 1}],
            },
            "saved_card_id": card,
        },
    )


def signal(client: TestClient, payment: dict[str, Any]) -> None:
    result = client.post(
        "/internal/v1/yookassa/webhook",
        json={"event": "payment.succeeded", "object": payment},
    )
    assert result.status_code == 200, result.text


def test_hold_settlement_saved_card_reuse_and_removal(
    checkout_client: tuple[TestClient, FakeProvider, UUID], auth_keys: tuple[bytes, bytes]
) -> None:
    client, provider, dish = checkout_client
    private, _ = auth_keys
    customer = auth(private)
    stranger = auth(private)
    staff = auth(private, "COOK")
    booking = slot(client, private)
    key = str(uuid4())

    assert (
        start(client, customer, booking, dish, key, total=999).json()["detail"]["code"]
        == "PRICE_CHANGED"
    )
    attempt = start(client, customer, booking, dish, key)
    assert attempt.status_code == 201, attempt.text
    assert attempt.json()["state"] == "pending"
    attempt_id = attempt.json()["id"]
    assert attempt.json()["confirmation_token"] == "fixture-token"
    assert start(client, customer, booking, dish, key).json()["id"] == attempt_id
    assert provider.create_count == 1
    assert client.get("/checkout/" + attempt_id, headers=stranger).status_code == 404
    assert client.get("/", headers=staff).json()["total"] == 0
    assert (
        start(client, stranger, booking, dish, str(uuid4())).json()["detail"]["code"] == "SLOT_FULL"
    )

    signal(client, provider.pay(attempt_id, save=True))
    signal(client, provider.pay(attempt_id, save=True))
    paid = client.get("/checkout/request/" + key, headers=customer).json()
    assert paid["order_id"] and paid["state"] == "paid"
    assert client.get("/", headers=staff).json()["total"] == 1
    assert client.get("/" + paid["order_id"], headers=staff).json()["payment_status"] == "PAID"

    cards = client.get("/checkout/methods", headers=customer).json()["cards"]
    assert len(cards) == 1
    card = cards[0]
    assert card == {"id": card["id"], "last4": "7812", "scheme": "Mir"}
    assert client.get("/checkout/methods", headers=stranger).json()["cards"] == []
    second_booking = slot(client, private)
    assert (
        start(client, stranger, second_booking, dish, str(uuid4()), card["id"]).status_code == 404
    )
    second = start(client, customer, second_booking, dish, str(uuid4()), card["id"])
    assert second.status_code == 201, second.text
    assert second.json()["state"] == "paid"
    assert client.delete("/checkout/methods/" + card["id"], headers=customer).status_code == 204
    signal(client, provider.pay(attempt_id, save=True))
    assert client.get("/checkout/methods", headers=customer).json()["cards"] == []
    assert (
        start(client, customer, slot(client, private), dish, str(uuid4()), card["id"]).status_code
        == 404
    )


def test_late_charge_after_abandonment_refunds_and_releases_capacity(
    checkout_client: tuple[TestClient, FakeProvider, UUID], auth_keys: tuple[bytes, bytes]
) -> None:
    client, provider, dish = checkout_client
    private, _ = auth_keys
    customer = auth(private)
    booking = slot(client, private)
    attempt = start(client, customer, booking, dish, str(uuid4())).json()
    blocked = start(client, customer, booking, dish, str(uuid4()))
    assert blocked.json()["detail"]["code"] == "PAYMENT_IN_PROGRESS"
    after_cancel = client.delete("/checkout/" + attempt["id"], headers=customer)
    assert after_cancel.json()["state"] == "abandoned"
    assert client.get("/checkout/active", headers=customer).json() is None
    other = start(client, customer, booking, dish, str(uuid4()))
    assert other.status_code == 201, other.text
    signal(client, provider.pay(attempt["id"], save=False))
    signal(client, provider.pay(attempt["id"], save=False))
    assert client.get("/checkout/active", headers=customer).json()["id"] == other.json()["id"]
    result = client.get("/checkout/" + attempt["id"], headers=customer).json()
    assert result["state"] == "refund_pending" and result["order_id"] is None
    assert client.portal is not None
    for _ in range(2):
        client.portal.call(
            advance,
            client.app.state.database,
            client.app.state.settings,
            client.app.state.yookassa,
            UUID(attempt["id"]),
        )
    final = client.get("/checkout/" + attempt["id"], headers=customer).json()
    assert final["state"] == "refunded"
    assert len(provider.refunds) == 1
    assert client.get("/", headers=auth(private, "COOK")).json()["total"] == 0


def test_concurrent_holds_create_only_one_payment(
    checkout_client: tuple[TestClient, FakeProvider, UUID], auth_keys: tuple[bytes, bytes]
) -> None:
    client, provider, dish = checkout_client
    private, _ = auth_keys
    booking = slot(client, private)

    def attempt(_: int) -> int:
        return start(client, auth(private), booking, dish, str(uuid4())).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(attempt, range(2))) == [201, 409]
    assert provider.create_count == 1


def test_cancellation_of_paid_order_queues_one_refund(
    checkout_client: tuple[TestClient, FakeProvider, UUID], auth_keys: tuple[bytes, bytes]
) -> None:
    client, provider, dish = checkout_client
    private, _ = auth_keys
    customer = auth(private)
    attempt = start(client, customer, slot(client, private), dish, str(uuid4())).json()
    signal(client, provider.pay(attempt["id"], save=False))
    paid = client.get("/checkout/" + attempt["id"], headers=customer).json()
    for _ in range(2):
        cancelled = client.post(
            "/" + paid["order_id"] + "/cancel", headers=customer, json={"expected_version": 1}
        )
        assert cancelled.json()["payment_status"] == "REFUND_PENDING"
    assert client.portal is not None
    client.portal.call(
        advance,
        client.app.state.database,
        client.app.state.settings,
        client.app.state.yookassa,
        UUID(attempt["id"]),
    )
    assert (
        client.get("/" + paid["order_id"], headers=customer).json()["payment_status"] == "REFUNDED"
    )

    async def evidence() -> tuple[list[str], str]:
        async with client.app.state.database.sessions() as db:
            events = list(
                await db.scalars(select(OutboxEvent.event_type).order_by(OutboxEvent.occurred_at))
            )
            state = await db.scalar(select(CheckoutIntent.state))
            return events, state

    assert client.portal.call(evidence) == (["ORDER_CREATED", "ORDER_CANCELLED"], "refunded")
    assert len(provider.refunds) == 1


def test_lost_create_ack_reconciles_without_resubmitting_after_hold_release(
    checkout_client: tuple[TestClient, FakeProvider, UUID], auth_keys: tuple[bytes, bytes]
) -> None:
    client, provider, dish = checkout_client
    private, _ = auth_keys
    customer = auth(private)
    provider.lose_response = True
    attempt = start(client, customer, slot(client, private), dish, str(uuid4())).json()
    assert attempt["confirmation_token"] is None
    assert client.delete("/checkout/" + attempt["id"], headers=customer).json()["state"] == "review"
    assert client.get("/checkout/active", headers=customer).json() is None
    replacement = start(client, customer, slot(client, private), dish, str(uuid4()))
    assert replacement.status_code == 201, replacement.text
    provider.pay(attempt["id"], save=False)
    assert client.portal is not None
    for _ in range(2):
        client.portal.call(
            advance,
            client.app.state.database,
            client.app.state.settings,
            client.app.state.yookassa,
            UUID(attempt["id"]),
        )
    final = client.get("/checkout/" + attempt["id"], headers=customer).json()
    assert final["state"] == "refunded"
    assert final["order_id"] is None
    assert provider.create_count == 2
    assert len(provider.refunds) == 1


def test_flexible_hold_blocks_capacity_and_expiry_releases_managed_stock(
    checkout_client: tuple[TestClient, FakeProvider, UUID], auth_keys: tuple[bytes, bytes]
) -> None:
    client, provider, _ = checkout_client
    private, _ = auth_keys
    start_at, order, admin, _, _ = setup_template(client, private)
    first_item = order["items"][0]["menu_item_id"]
    assert (
        client.put(
            "/inventory/" + first_item, headers=admin, json={"remaining_quantity": 1}
        ).status_code
        == 200
    )
    other_item = uuid4()
    client.app.state.menu.dishes[other_item] = DishSnapshot(other_item, "Salad", 12000)
    customer = auth(private)
    first = client.post(
        "/checkout",
        headers={**customer, "Idempotency-Key": str(uuid4())},
        json={"order": order},
    )
    assert first.status_code == 201, first.text
    checkout_id = UUID(first.json()["id"])
    other_order = {**order, "items": [{"menu_item_id": str(other_item), "quantity": 1}]}
    second = client.post(
        "/checkout",
        headers={**auth(private), "Idempotency-Key": str(uuid4())},
        json={"order": other_order},
    )
    assert second.json()["detail"]["code"] == "BOOKING_UNAVAILABLE"
    later = {**order, "start_time": (start_at + timedelta(minutes=45)).isoformat()}
    no_stock = client.post(
        "/checkout",
        headers={**auth(private), "Idempotency-Key": str(uuid4())},
        json={"order": later},
    )
    assert no_stock.json()["detail"]["code"] == "INSUFFICIENT_STOCK"

    async def expire() -> None:
        async with client.app.state.database.sessions() as db, db.begin():
            intent = await db.get(CheckoutIntent, checkout_id)
            intent.expires_at = datetime.now(UTC) - timedelta(seconds=1)

    assert client.portal is not None
    client.portal.call(expire)
    client.portal.call(
        advance,
        client.app.state.database,
        client.app.state.settings,
        client.app.state.yookassa,
        checkout_id,
    )
    assert (
        client.get("/checkout/" + str(checkout_id), headers=customer).json()["state"] == "abandoned"
    )
    assert client.get("/checkout/active", headers=customer).json() is None
    unblocked = client.post(
        "/checkout",
        headers={**customer, "Idempotency-Key": str(uuid4())},
        json={"order": order},
    )
    assert unblocked.status_code == 201, unblocked.text
    assert provider.create_count == 2
