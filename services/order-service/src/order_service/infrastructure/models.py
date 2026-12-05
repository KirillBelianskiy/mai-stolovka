from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from uuid import UUID, uuid4

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    Enum,
    ForeignKey,
    Index,
    Sequence,
    String,
    UniqueConstraint,
    false,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from order_service.domain.orders import OrderPaymentStatus, OrderStatus
from order_service.infrastructure.database import Base

ORDER_NUMBER_SEQUENCE = Sequence("order_number_seq", metadata=Base.metadata)


class TimeSlot(Base):
    __tablename__ = "time_slots"
    __table_args__ = (
        CheckConstraint("start_time < end_time", name="slot_time_order"),
        CheckConstraint("capacity > 0", name="positive_capacity"),
        CheckConstraint(
            "current_orders >= 0 AND current_orders <= capacity", name="slot_capacity_bounds"
        ),
        Index("ix_time_slots_start_time", "start_time"),
    )
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    start_time: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    end_time: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    capacity: Mapped[int]
    current_orders: Mapped[int] = mapped_column(default=0, server_default=text("0"))


class WeeklyTemplate(Base):
    __tablename__ = "weekly_templates"
    __table_args__ = (
        CheckConstraint("opens_at < closes_at", name="template_time_order"),
        CheckConstraint("capacity > 0", name="template_positive_capacity"),
        CheckConstraint(
            "default_duration_minutes > 0 AND default_duration_minutes <= max_duration_minutes",
            name="template_durations",
        ),
    )
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    name: Mapped[str] = mapped_column(String(120))
    opens_at: Mapped[str] = mapped_column(String(5))
    closes_at: Mapped[str] = mapped_column(String(5))
    weekdays: Mapped[list[int]] = mapped_column(JSONB)
    capacity: Mapped[int]
    default_duration_minutes: Mapped[int]
    max_duration_minutes: Mapped[int]
    enabled: Mapped[bool]
    exceptions: Mapped[list[dict[str, Any]]] = mapped_column(JSONB)


class Order(Base):
    __tablename__ = "orders"
    __table_args__ = (
        CheckConstraint("total_amount >= 0", name="nonnegative_total"),
        CheckConstraint("version > 0", name="positive_order_version"),
        CheckConstraint(
            "payment_status IN ('NOT_REQUIRED','DEMO_PAID','DEMO_REFUNDED',"
            "'PAID','REFUND_PENDING','REFUNDED','REFUND_FAILED')",
            name="order_payment_status",
        ),
        CheckConstraint(
            "(fulfillment_type IS NULL AND slot_id IS NOT NULL "
            "AND booking_start IS NULL AND booking_end IS NULL) OR "
            "(fulfillment_type IS NOT NULL AND slot_id IS NULL AND booking_start IS NOT NULL "
            "AND ((fulfillment_type = 'TAKEAWAY' AND booking_end IS NULL) OR "
            "(fulfillment_type = 'DINE_IN' AND booking_end IS NOT NULL "
            "AND booking_start < booking_end)))",
            name="order_booking_shape",
        ),
        Index("ix_orders_booking_start", "booking_start"),
        Index("ix_orders_user_created", "user_id", "created_at"),
        Index("ix_orders_status_created", "status", "created_at"),
    )
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    order_number: Mapped[str] = mapped_column(String(32), unique=True)
    user_id: Mapped[UUID]
    slot_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("time_slots.id", ondelete="RESTRICT"), index=True
    )
    booking_start: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    booking_end: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    fulfillment_type: Mapped[str | None] = mapped_column(String(8))
    status: Mapped[OrderStatus] = mapped_column(
        Enum(OrderStatus, native_enum=False, create_constraint=True, name="order_status")
    )
    total_amount: Mapped[int]
    payment_status: Mapped[OrderPaymentStatus] = mapped_column(
        String(16), default="NOT_REQUIRED", server_default="NOT_REQUIRED"
    )
    version: Mapped[int] = mapped_column(default=1, server_default=text("1"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    items: Mapped[list[OrderItem]] = relationship(
        cascade="all, delete-orphan", lazy="raise", order_by="OrderItem.menu_item_id"
    )
    slot: Mapped[TimeSlot | None] = relationship(lazy="raise")


class DishStock(Base):
    __tablename__ = "dish_stock"
    __table_args__ = (CheckConstraint("remaining_quantity >= 0", name="dish_stock_nonnegative"),)
    menu_item_id: Mapped[UUID] = mapped_column(primary_key=True)
    remaining_quantity: Mapped[int | None] = mapped_column(BigInteger)


class OrderItem(Base):
    __tablename__ = "order_items"
    __table_args__ = (
        CheckConstraint("quantity > 0", name="positive_item_quantity"),
        CheckConstraint("price_at_moment >= 0", name="nonnegative_item_price"),
        UniqueConstraint("order_id", "menu_item_id", name="unique_order_dish"),
    )
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    order_id: Mapped[UUID] = mapped_column(ForeignKey("orders.id", ondelete="CASCADE"), index=True)
    menu_item_id: Mapped[UUID]
    stock_reserved: Mapped[bool] = mapped_column(default=False, server_default=false())
    quantity: Mapped[int]
    price_at_moment: Mapped[int]
    name_at_moment: Mapped[str] = mapped_column(String(256))


class IdempotencyRecord(Base):
    __tablename__ = "idempotency_records"
    user_id: Mapped[UUID] = mapped_column(primary_key=True)
    key: Mapped[UUID] = mapped_column(primary_key=True)
    fingerprint: Mapped[str] = mapped_column(String(64))
    order_id: Mapped[UUID | None] = mapped_column(ForeignKey("orders.id", ondelete="RESTRICT"))
    response_body: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class OutboxEvent(Base):
    __tablename__ = "outbox_events"
    __table_args__ = (
        UniqueConstraint("aggregate_id", "aggregate_version", name="unique_order_event_version"),
    )
    event_id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    aggregate_id: Mapped[UUID] = mapped_column(
        ForeignKey("orders.id", ondelete="RESTRICT"), index=True
    )
    aggregate_version: Mapped[int]
    event_type: Mapped[str] = mapped_column(String(32))
    envelope: Mapped[dict[str, Any]] = mapped_column(JSONB)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)


class DemoWallet(Base):
    __tablename__ = "demo_wallets"
    __table_args__ = (
        CheckConstraint(
            "balance >= 0 AND balance <= total_credited AND total_credited <= 2147483647",
            name="demo_wallet_bounds",
        ),
    )
    user_id: Mapped[UUID] = mapped_column(primary_key=True)
    balance: Mapped[int] = mapped_column(default=0, server_default=text("0"))
    total_credited: Mapped[int] = mapped_column(default=0, server_default=text("0"))


class DemoCreditRequest(Base):
    __tablename__ = "demo_credit_requests"
    key: Mapped[UUID] = mapped_column(primary_key=True)
    user_id: Mapped[UUID]
    amount: Mapped[int]
    actor_id: Mapped[UUID]
    response_body: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)


class WalletTopup(Base):
    __tablename__ = "wallet_topups"
    __table_args__ = (
        UniqueConstraint("user_id", "idempotency_key", name="wallet_topup_client_key"),
        CheckConstraint("amount BETWEEN 10000 AND 500000", name="wallet_topup_amount"),
        CheckConstraint(
            "currency = 'RUB' AND provider = 'PAYMASTER_TEST'", name="wallet_topup_provider"
        ),
        CheckConstraint(
            "(status = 'PENDING' AND paid_at IS NULL AND telegram_payment_charge_id IS NULL "
            "AND provider_payment_charge_id IS NULL) OR "
            "(status = 'PAID' AND paid_at IS NOT NULL AND telegram_payment_charge_id IS NOT NULL "
            "AND provider_payment_charge_id IS NOT NULL AND pre_checkout_query_id IS NOT NULL)",
            name="wallet_topup_status",
        ),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True)
    user_id: Mapped[UUID] = mapped_column(index=True)
    amount: Mapped[int]
    currency: Mapped[str] = mapped_column(String(3), server_default="RUB")
    provider: Mapped[str] = mapped_column(String(20), server_default="PAYMASTER_TEST")
    status: Mapped[str] = mapped_column(String(7), server_default="PENDING")
    invoice_payload: Mapped[str] = mapped_column(String(64), unique=True)
    invoice_url: Mapped[str | None] = mapped_column(String(256))
    idempotency_key: Mapped[UUID]
    pre_checkout_query_id: Mapped[str | None] = mapped_column(String(256))
    telegram_payment_charge_id: Mapped[str | None] = mapped_column(String(256), unique=True)
    provider_payment_charge_id: Mapped[str | None] = mapped_column(String(256), unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    @property
    def invoice_state(self) -> Literal["PAID", "CONFIRMING", "EXPIRED", "OPEN", "UNISSUED"]:
        if self.status == "PAID":
            return "PAID"
        if self.pre_checkout_query_id is not None:
            return "CONFIRMING"
        if self.created_at <= datetime.now(UTC) - timedelta(hours=24):
            return "EXPIRED"
        return "OPEN" if self.invoice_url is not None else "UNISSUED"


class DemoLedger(Base):
    __tablename__ = "demo_ledger"
    __table_args__ = (
        CheckConstraint("amount >= 0", name="demo_ledger_nonnegative_amount"),
        CheckConstraint("kind IN ('CREDIT','DEBIT','REFUND','TOPUP')", name="demo_ledger_kind"),
        CheckConstraint(
            "(kind = 'CREDIT' AND credit_key IS NOT NULL AND order_id IS NULL "
            "AND actor_id IS NOT NULL AND topup_id IS NULL AND amount > 0) OR "
            "(kind IN ('DEBIT','REFUND') AND order_id IS NOT NULL AND credit_key IS NULL "
            "AND topup_id IS NULL) OR "
            "(kind = 'TOPUP' AND topup_id IS NOT NULL AND order_id IS NULL "
            "AND credit_key IS NULL AND actor_id IS NULL AND amount > 0)",
            name="demo_ledger_reference",
        ),
        UniqueConstraint("order_id", "kind", name="demo_order_ledger_once"),
        UniqueConstraint("credit_key", name="demo_credit_ledger_once"),
    )
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    user_id: Mapped[UUID] = mapped_column(ForeignKey("demo_wallets.user_id", ondelete="RESTRICT"))
    kind: Mapped[str] = mapped_column(String(6))
    amount: Mapped[int]
    order_id: Mapped[UUID | None] = mapped_column(ForeignKey("orders.id", ondelete="RESTRICT"))
    credit_key: Mapped[UUID | None] = mapped_column(
        ForeignKey("demo_credit_requests.key", ondelete="RESTRICT")
    )
    actor_id: Mapped[UUID | None]
    topup_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("wallet_topups.id", ondelete="RESTRICT"), unique=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
