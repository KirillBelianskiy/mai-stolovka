import asyncio
import json
from uuid import uuid4

import httpx
import pytest

from order_service.domain.orders import OrderError
from order_service.infrastructure.yookassa import YooKassa, verify_payment


def test_new_card_is_embedded_and_conditionally_saved() -> None:
    attempt = uuid4()

    def reply(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v3/payments"
        assert request.headers["Idempotence-Key"] == str(attempt)
        assert json.loads(request.content) == {
            "amount": {"value": "405.03", "currency": "RUB"},
            "capture": True,
            "confirmation": {"type": "embedded"},
            "metadata": {"checkout_id": str(attempt)},
        }
        return httpx.Response(200, json={"id": str(uuid4()), "test": True})

    async def create() -> None:
        async with httpx.AsyncClient(
            base_url="https://api.yookassa.ru", transport=httpx.MockTransport(reply)
        ) as http:
            assert (await YooKassa(http).create_payment(attempt, 40503, None))["test"] is True

    asyncio.run(create())


@pytest.mark.parametrize(
    "change",
    [
        {"test": False},
        {"amount": {"value": "405.00", "currency": "USD"}},
        {"metadata": {"checkout_id": "another"}},
        {"recipient": {"account_id": "another"}},
        {"paid": False},
    ],
)
def test_success_requires_matching_verified_details(change: dict[str, object]) -> None:
    attempt = uuid4()
    payment_id = str(uuid4())
    payment = {
        "id": payment_id,
        "test": True,
        "status": "succeeded",
        "paid": True,
        "amount": {"value": "405.00", "currency": "RUB"},
        "metadata": {"checkout_id": str(attempt)},
        "recipient": {"account_id": "test-shop"},
        "payment_method": {"type": "bank_card"},
    }
    assert verify_payment(payment, attempt, 40500, "test-shop", payment_id) == "succeeded"
    non_card = payment | {"payment_method": {"type": "sbp"}}
    assert verify_payment(non_card, attempt, 40500, "test-shop", payment_id) == "unsupported"
    with pytest.raises(OrderError):
        verify_payment(payment | change, attempt, 40500, "test-shop", payment_id)
