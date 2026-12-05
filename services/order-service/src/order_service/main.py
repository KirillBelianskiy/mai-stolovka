import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

import httpx
from asyncpg.exceptions import PostgresError  # type: ignore[import-untyped]
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from sqlalchemy.exc import SQLAlchemyError

from order_service.api.checkout import hooks as checkout_hooks
from order_service.api.checkout import router as checkout_router
from order_service.api.health import router
from order_service.api.inventory import router as inventory_router
from order_service.api.occupancy import router as occupancy_router
from order_service.api.orders import router as business_router
from order_service.api.slots import router as slots_router
from order_service.api.templates import router as templates_router
from order_service.api.topups import internal as payment_internal_router
from order_service.api.topups import router as topups_router
from order_service.api.wallet import router as wallet_router
from order_service.application.checkout_worker import checkout_worker
from order_service.config import Settings
from order_service.domain.orders import OrderError
from order_service.infrastructure.database import Database
from order_service.infrastructure.menu import MenuClient
from order_service.infrastructure.tokens import TokenVerifier
from order_service.infrastructure.yookassa import API_ORIGIN, YooKassa


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    database = (
        Database(settings.database_url.get_secret_value(), settings.readiness_timeout_seconds)
        if settings.database_url
        else None
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        menu = MenuClient(settings)
        app.state.database = database
        app.state.menu = menu
        try:
            async with httpx.AsyncClient(
                base_url=settings.payment_user_base_url, timeout=8, trust_env=False
            ) as payments:
                app.state.payments_http = payments
                app.state.yookassa = None
                if settings.yookassa_ready and database is not None:
                    assert settings.yookassa_test_shop_id and settings.yookassa_test_secret
                    async with httpx.AsyncClient(
                        base_url=API_ORIGIN,
                        auth=(
                            settings.yookassa_test_shop_id,
                            settings.yookassa_test_secret.get_secret_value(),
                        ),
                        timeout=5,
                        trust_env=False,
                    ) as yookassa_http:
                        provider = YooKassa(yookassa_http)
                        app.state.yookassa = provider
                        worker = asyncio.create_task(checkout_worker(database, settings, provider))
                        try:
                            yield
                        finally:
                            worker.cancel()
                            with suppress(asyncio.CancelledError):
                                await worker
                else:
                    yield
        finally:
            await menu.close()
            if database is not None:
                await database.close()

    app = FastAPI(
        title="MAI Food — Order Service",
        lifespan=lifespan,
        servers=[{"url": settings.root_path}],
    )
    app.state.tokens = TokenVerifier(settings)
    app.state.settings = settings

    @app.exception_handler(SQLAlchemyError)
    @app.exception_handler(PostgresError)
    @app.exception_handler(OSError)
    @app.exception_handler(TimeoutError)
    async def database_error(request: Request, error: Exception) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": "Database is unavailable"})

    @app.exception_handler(OrderError)
    async def order_error(request: Request, error: OrderError) -> JSONResponse:
        headers = {"Retry-After": "1"} if error.status == 503 else None
        return JSONResponse(
            status_code=error.status, content={"detail": error.detail}, headers=headers
        )

    app.include_router(templates_router)
    app.include_router(occupancy_router)
    app.include_router(slots_router)
    app.include_router(router)
    app.include_router(wallet_router)
    app.include_router(topups_router)
    app.include_router(payment_internal_router)
    app.include_router(inventory_router)
    app.include_router(checkout_router)
    app.include_router(checkout_hooks)
    app.include_router(business_router)
    return app
