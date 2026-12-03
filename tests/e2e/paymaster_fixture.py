"""Install a fake Bot API only in the disposable production test's User container."""

from fastapi import FastAPI
from user_service.api.payments import PaymentGateway
from user_service.main import create_app


async def bot_call(self: PaymentGateway, method: str, body: dict[str, object]) -> object:
    match method:
        case "createInvoiceLink":
            assert body["currency"] == "RUB"
            assert body["provider_token"] == "10000:TEST:synthetic"
            assert body["prices"] == [{"label": "Тестовое пополнение", "amount": 30000}]
            return "https://t.me/$production-test-invoice"
        case "answerPreCheckoutQuery":
            assert isinstance(body["ok"], bool)
            return True
        case _:
            raise AssertionError("Unexpected Bot API method")


def create_fixture_app() -> FastAPI:
    PaymentGateway.bot_call = bot_call
    return create_app()
