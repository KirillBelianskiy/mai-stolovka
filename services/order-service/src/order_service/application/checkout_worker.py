import asyncio
import logging
from uuid import UUID

from asyncpg.exceptions import PostgresError  # type: ignore[import-untyped]
from sqlalchemy.exc import SQLAlchemyError

from order_service.application.checkout import advance, due_checkouts
from order_service.config import Settings
from order_service.domain.orders import OrderError
from order_service.infrastructure.database import Database
from order_service.infrastructure.yookassa import YooKassa

logger = logging.getLogger(__name__)


async def reconcile(
    database: Database, settings: Settings, provider: YooKassa, checkout_id: UUID
) -> None:
    try:
        await advance(database, settings, provider, checkout_id)
    except (OrderError, SQLAlchemyError, PostgresError, OSError, TimeoutError) as error:
        logger.warning(
            "YooKassa checkout %s will be retried (%s)", checkout_id, type(error).__name__
        )


async def checkout_worker(database: Database, settings: Settings, provider: YooKassa) -> None:
    shop = settings.yookassa_test_shop_id
    assert shop is not None
    slots = asyncio.Semaphore(4)

    async def limited(checkout_id: UUID) -> None:
        async with slots:
            await reconcile(database, settings, provider, checkout_id)

    while True:
        try:
            async with asyncio.TaskGroup() as group:
                for checkout_id in await due_checkouts(database, shop):
                    group.create_task(limited(checkout_id))
        except* (SQLAlchemyError, PostgresError, OSError, TimeoutError) as errors:
            logger.warning(
                "YooKassa queue is unavailable (%s)", type(errors.exceptions[0]).__name__
            )
        await asyncio.sleep(2)
