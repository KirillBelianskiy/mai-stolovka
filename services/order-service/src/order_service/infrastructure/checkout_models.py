"""Durable TEST payment state. Unpaid holds are separate from customer and staff orders."""

from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import DateTime, ForeignKey, Index, String, UniqueConstraint, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from order_service.infrastructure.database import Base


class SavedCard(Base):
    __tablename__ = "yookassa_saved_cards"
    __table_args__ = (
        UniqueConstraint("shop_id", "method_fingerprint", name="yookassa_saved_method"),
        Index("ix_yookassa_saved_cards_customer", "user_id", "shop_id"),
    )
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    user_id: Mapped[UUID]
    shop_id: Mapped[str] = mapped_column(String(32))
    method_fingerprint: Mapped[str] = mapped_column(String(64))
    provider_method: Mapped[str | None] = mapped_column(String(36))
    last4: Mapped[str] = mapped_column(String(4))
    scheme: Mapped[str | None] = mapped_column(String(32))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class CheckoutIntent(Base):
    __tablename__ = "yookassa_checkouts"
    __table_args__ = (
        UniqueConstraint("user_id", "request_key", name="yookassa_checkout_request"),
        Index("ix_yookassa_checkouts_customer", "user_id", "expires_at"),
        Index("ix_yookassa_checkouts_poll", "poll_after"),
        Index("ix_yookassa_checkouts_booking", "booking_start", "booking_end"),
    )
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    user_id: Mapped[UUID]
    request_key: Mapped[UUID]
    fingerprint: Mapped[str] = mapped_column(String(64))
    shop_id: Mapped[str] = mapped_column(String(32))
    amount: Mapped[int]
    slot_id: Mapped[UUID | None] = mapped_column(ForeignKey("time_slots.id", ondelete="SET NULL"))
    fulfillment_type: Mapped[str | None] = mapped_column(String(8))
    booking_start: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    booking_end: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    items: Mapped[list[dict[str, Any]]] = mapped_column(JSONB)
    card_id: Mapped[UUID | None] = mapped_column(ForeignKey("yookassa_saved_cards.id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    released_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    poll_after: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    provider_payment: Mapped[str | None] = mapped_column(String(36), unique=True)
    confirmation_token: Mapped[str | None] = mapped_column(String(256))
    state: Mapped[str] = mapped_column(String(24))
    order_id: Mapped[UUID | None] = mapped_column(ForeignKey("orders.id"), unique=True)
    refund_key: Mapped[UUID | None]
    refund_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    provider_refund: Mapped[str | None] = mapped_column(String(36), unique=True)
