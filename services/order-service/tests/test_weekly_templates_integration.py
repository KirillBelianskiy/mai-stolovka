from concurrent.futures import ThreadPoolExecutor
from datetime import date

import pytest
from conftest import auth
from fastapi.testclient import TestClient
from test_weekly_templates import TEMPLATE

from order_service.application.templates import get_day_templates

PATH = "/schedule/templates"
pytestmark = pytest.mark.integration


def test_template_writes_toggle_permissions_and_touching_boundaries(
    integration_client: TestClient, auth_keys: tuple[bytes, bytes]
) -> None:
    client, admin = integration_client, auth(auth_keys[0], "ADMIN")
    created = client.post(PATH, headers=admin, json=TEMPLATE)
    assert created.status_code == 201, created.text
    url = f"{PATH}/{created.json()['id']}"
    for role in ("CLIENT", "COOK", "CASHIER"):
        headers = auth(auth_keys[0], role)
        assert client.get(PATH, headers=headers).status_code == 403
        assert client.post(PATH, headers=headers, json=TEMPLATE).status_code == 403
        assert client.put(url, headers=headers, json=TEMPLATE).status_code == 403
    for override in ({"opens_at": "17:59", "closes_at": "21:00"}, {"weekdays": [5, 6]}):
        overlap = client.post(PATH, headers=admin, json=TEMPLATE | override | {"exceptions": []})
        assert overlap.status_code == 409 and overlap.json()["detail"]["code"] == "TEMPLATE_OVERLAP"
    for override in ({"opens_at": "18:00", "closes_at": "21:00"}, {"weekdays": [6, 7]}):
        assert (
            client.post(
                PATH, headers=admin, json=TEMPLATE | override | {"exceptions": []}
            ).status_code
            == 201
        )
    disabled = TEMPLATE | {"enabled": False}
    assert client.put(url, headers=admin, json=disabled).status_code == 200
    assert client.put(url, headers=admin, json=disabled | {"capacity": 5}).json()["capacity"] == 5
    assert client.post(PATH, headers=admin, json=TEMPLATE).status_code == 201
    assert client.put(url, headers=admin, json=TEMPLATE).status_code == 409
    assert any(not item["enabled"] for item in client.get(PATH, headers=admin).json())


def test_simultaneous_template_inserts_cannot_overlap(
    integration_client: TestClient, auth_keys: tuple[bytes, bytes]
) -> None:
    headers = auth(auth_keys[0], "ADMIN")
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(
            pool.map(
                lambda _: integration_client.post(PATH, headers=headers, json=TEMPLATE), range(2)
            )
        )
    assert sorted(response.status_code for response in results) == [201, 409]


def test_weekday_recurrence_and_disabled_availability(
    integration_client: TestClient, auth_keys: tuple[bytes, bytes]
) -> None:
    client, headers = integration_client, auth(auth_keys[0], "ADMIN")
    monday = TEMPLATE | {"weekdays": [1]}
    result = client.post(PATH, headers=headers, json=monday)
    assert result.status_code == 201, result.text

    async def names(day: date) -> list[str]:
        async with client.app.state.database.sessions() as db:
            return [template.name for template in await get_day_templates(db, day)]

    assert client.portal is not None
    for day in [date(2026, 12, 7), date(2026, 12, 14)]:
        assert client.portal.call(names, day) == ["Дневная смена"]
    assert client.portal.call(names, date(2026, 12, 8)) == []
    url = f"{PATH}/{result.json()['id']}"
    assert client.put(url, headers=headers, json=monday | {"enabled": False}).status_code == 200
    assert client.portal.call(names, date(2026, 12, 7)) == []
    assert client.put(url, headers=headers, json=monday).status_code == 200
    assert client.portal.call(names, date(2026, 12, 7)) == ["Дневная смена"]
