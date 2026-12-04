import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

import httpx
from asyncpg.exceptions import PostgresError  # type: ignore[import-untyped]
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from sqlalchemy.exc import SQLAlchemyError

from user_service.api.accounts import router as business_router
from user_service.api.health import router
from user_service.api.payments import PaymentGateway, run_payment_receipts
from user_service.api.payments import router as payment_router
from user_service.api.recipients import router as recipient_router
from user_service.config import Settings
from user_service.infrastructure.database import Database
from user_service.infrastructure.service_tokens import NotificationServiceTokenVerifier
from user_service.infrastructure.signing import TokenIssuer


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    database = (
        Database(settings.database_url.get_secret_value(), settings.readiness_timeout_seconds)
        if settings.database_url
        else None
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.database = database
        try:
            async with httpx.AsyncClient(trust_env=False) as http:
                gateway = PaymentGateway(settings, http)
                app.state.payments = gateway
                worker = (
                    asyncio.create_task(run_payment_receipts(database, gateway))
                    if database is not None
                    and settings.paymaster_service_secret is not None
                    and settings.paymaster_service_secret.get_secret_value()
                    else None
                )
                try:
                    yield
                finally:
                    if worker is not None:
                        worker.cancel()
                        with suppress(asyncio.CancelledError):
                            await worker
        finally:
            if database is not None:
                await database.close()

    app = FastAPI(
        title="MAI Food — User Service",
        lifespan=lifespan,
        servers=[{"url": settings.root_path}],
    )
    app.state.tokens = TokenIssuer(settings)
    app.state.notification_tokens = NotificationServiceTokenVerifier(settings)
    app.state.settings = settings

    @app.exception_handler(SQLAlchemyError)
    @app.exception_handler(PostgresError)
    @app.exception_handler(OSError)
    @app.exception_handler(TimeoutError)
    async def database_error(request: Request, error: Exception) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": "Database is unavailable"})

    app.include_router(router)
    app.include_router(business_router)
    app.include_router(recipient_router)
    app.include_router(payment_router)
    return app
