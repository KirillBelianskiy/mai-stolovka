from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from threading import Barrier
from uuid import uuid4

import pytest
from conftest import auth
from test_order_integration import db_query, submit
from test_wallet_integration import credit

from order_service.application.availability import MOSCOW
from order_service.domain.orders import DishSnapshot

pytestmark = pytest.mark.integration


def setup_template(client, private, *, capacity=1):
    now = datetime.now(MOSCOW)
    start = (now + timedelta(days=1)).replace(hour=12, minute=0, second=0, microsecond=0)
    template = {
        "name": "Обед",
        "opens_at": "11:00",
        "closes_at": "15:00",
        "weekdays": [start.isoweekday()],
        "capacity": capacity,
        "default_duration_minutes": 30,
        "max_duration_minutes": 60,
        "enabled": True,
        "exceptions": [],
    }
    admin = auth(private, "ADMIN")
    response = client.post("/schedule/templates", headers=admin, json=template)
    assert response.status_code == 201, response.text
    item = uuid4()
    client.app.state.menu.dishes[item] = DishSnapshot(item, "Суп", 12000)
    body = {
        "start_time": start.astimezone(UTC).isoformat(),
        "fulfillment_type": "DINE_IN",
        "duration_minutes": 30,
        "expected_total_amount": 12000,
        "items": [{"menu_item_id": str(item), "quantity": 1}],
    }
    return start, body, admin, template, response.json()["id"]


def test_last_seat_concurrency_takeaway_and_back_to_back(integration_client, auth_keys):
    client, private = integration_client, auth_keys[0]
    start, body, _, _, _ = setup_template(client, private)
    # Distinct dishes and wallets let transactions reach the booking lock independently.
    second_item = uuid4()
    client.app.state.menu.dishes[second_item] = DishSnapshot(second_item, "Салат", 12000)
    second = {**body, "items": [{"menu_item_id": str(second_item), "quantity": 1}]}
    start_gate = Barrier(2, timeout=5)

    def checkout(payload):
        start_gate.wait()
        return submit(client, payload, auth(private))

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(checkout, [body, second]))
    assert sorted(result.status_code for result in results) == [201, 409]
    rejected = next(result.json() for result in results if result.status_code == 409)
    assert rejected["detail"]["code"] == "BOOKING_UNAVAILABLE"
    assert rejected["detail"]["alternatives"]
    takeaway = {**body, "fulfillment_type": "TAKEAWAY", "duration_minutes": None}
    result = submit(client, takeaway, auth(private))
    assert result.status_code == 201, result.text
    assert result.json()["end_time"] is None
    next_start = (start + timedelta(minutes=30)).isoformat()
    result = submit(client, {**body, "start_time": next_start}, auth(private))
    assert result.status_code == 201, result.text


def test_template_edit_preserves_reservations_and_cancel_refunds_once(
    integration_client, auth_keys, integration_settings
):
    private = auth_keys[0]
    demo = integration_client
    demo.app.state.settings.demo_payments_enabled = True
    _, body, admin, template, template_id = setup_template(demo, private)
    owner_id = uuid4()
    owner = auth(private, user_id=owner_id)
    funded = credit(demo, private, owner_id, 200000)
    assert funded.status_code in (200, 201), funded.text
    key = uuid4()
    first = submit(demo, body, owner, key)
    assert first.status_code == 201, first.text
    order = first.json()
    url = f"/schedule/templates/{template_id}"
    update = demo.put(url, headers=admin, json={**template, "enabled": False, "opens_at": "13:00"})
    assert update.status_code == 200, update.text
    replay = submit(demo, body, owner, key)
    assert replay.json() == order
    loaded = demo.get(f"/{order['id']}", headers=owner).json()
    for field in ("start_time", "end_time"):
        assert datetime.fromisoformat(loaded[field]) == datetime.fromisoformat(order[field])
    assert demo.get("/wallet", headers=owner).json()["balance"] == 188000
    path = f"/{order['id']}/cancel"
    assert demo.post(path, headers=owner, json={"expected_version": 1}).status_code == 200
    assert demo.post(path, headers=owner, json={"expected_version": 1}).status_code == 200
    assert demo.get("/wallet", headers=owner).json()["balance"] == 200000
    ledger = db_query(integration_settings, "SELECT kind FROM demo_ledger ORDER BY created_at")
    assert ledger == [{"kind": "CREDIT"}, {"kind": "DEBIT"}, {"kind": "REFUND"}]


def test_active_legacy_booking_consumes_its_full_interval(integration_client, auth_keys):
    client, private = integration_client, auth_keys[0]
    start = (datetime.now(MOSCOW) + timedelta(days=1)).replace(
        hour=12, minute=0, second=0, microsecond=0
    )
    old_end = start + timedelta(minutes=30)
    admin = auth(private, "ADMIN")
    slot = client.post(
        "/slots",
        headers=admin,
        json={"start_time": start.isoformat(), "end_time": old_end.isoformat(), "capacity": 1},
    )
    assert slot.status_code == 201, slot.text
    item = uuid4()
    client.app.state.menu.dishes[item] = DishSnapshot(item, "Суп", 12000)
    legacy_body = {
        "slot_id": slot.json()["id"],
        "expected_total_amount": 12000,
        "items": [{"menu_item_id": str(item), "quantity": 1}],
    }
    owner = auth(private)
    legacy = submit(client, legacy_body, owner)
    assert legacy.status_code == 201, legacy.text
    _, body, _, _, _ = setup_template(client, private)
    assert submit(client, body, owner).status_code == 409
    next_visit = submit(client, {**body, "start_time": old_end.isoformat()}, owner)
    assert next_visit.status_code == 201, next_visit.text
    result = client.post(
        f"/{legacy.json()['id']}/cancel", headers=owner, json={"expected_version": 1}
    )
    assert result.status_code == 200, result.text
    new_visit = submit(client, body, owner)
    assert new_visit.status_code == 201, new_visit.text
