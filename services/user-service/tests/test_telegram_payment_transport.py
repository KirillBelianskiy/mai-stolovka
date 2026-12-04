import asyncio

import httpx
import pytest
from fastapi import HTTPException
from pydantic import SecretStr

from user_service.api.payments import PaymentGateway
from user_service.config import Settings


@pytest.mark.parametrize(
    ("outcome", "expected"),
    [
        ("connect", "TELEGRAM_INVOICE_UNREACHABLE"),
        (400, "TELEGRAM_INVOICE_REJECTED"),
        (429, "TELEGRAM_INVOICE_UNAVAILABLE"),
    ],
)
def test_telegram_errors_are_classified_without_revealing_provider_body(outcome, expected, caplog):
    async def scenario() -> None:
        def telegram(req: httpx.Request) -> httpx.Response:
            assert req.url.host == "api.telegram.org"
            if outcome == "connect":
                raise httpx.ConnectError("hidden credential", request=req)
            return httpx.Response(outcome, json={"ok": False, "description": "hidden credential"})

        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(telegram)) as external,
            httpx.AsyncClient() as internal,
        ):
            settings = Settings(telegram_bot_token=SecretStr("123456:" + "s" * 20))
            gateway = PaymentGateway(settings, internal, external)
            with pytest.raises(HTTPException) as failure:
                await gateway.bot_call("createInvoiceLink", {})
            assert failure.value.status_code == 503
            assert failure.value.detail == {"code": expected}

    asyncio.run(scenario())
    assert "hidden credential" not in caplog.text
