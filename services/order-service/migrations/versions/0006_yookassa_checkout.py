"""Store YooKassa TEST checkout holds, merchant-scoped cards, and refunds."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0006_yookassa_checkout"
down_revision = "0005_paymaster_test"


def upgrade() -> None:
    op.create_table(
        "yookassa_saved_cards",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("shop_id", sa.String(32), nullable=False),
        sa.Column("method_fingerprint", sa.String(64), nullable=False),
        sa.Column("provider_method", sa.String(36)),
        sa.Column("last4", sa.String(4), nullable=False),
        sa.Column("scheme", sa.String(32)),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.UniqueConstraint("shop_id", "method_fingerprint", name="yookassa_saved_method"),
    )
    op.create_index(
        "ix_yookassa_saved_cards_customer", "yookassa_saved_cards", ["user_id", "shop_id"]
    )
    op.create_table(
        "yookassa_checkouts",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("request_key", sa.Uuid(), nullable=False),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        sa.Column("shop_id", sa.String(32), nullable=False),
        sa.Column("amount", sa.Integer(), nullable=False),
        sa.Column("slot_id", sa.Uuid(), sa.ForeignKey("time_slots.id", ondelete="SET NULL")),
        sa.Column("fulfillment_type", sa.String(8)),
        sa.Column("booking_start", sa.DateTime(timezone=True), nullable=False),
        sa.Column("booking_end", sa.DateTime(timezone=True)),
        sa.Column("items", postgresql.JSONB(), nullable=False),
        sa.Column("card_id", sa.Uuid(), sa.ForeignKey("yookassa_saved_cards.id")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("released_at", sa.DateTime(timezone=True)),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("poll_after", sa.DateTime(timezone=True)),
        sa.Column("provider_payment", sa.String(36), unique=True),
        sa.Column("confirmation_token", sa.String(256)),
        sa.Column("state", sa.String(24), nullable=False),
        sa.Column("order_id", sa.Uuid(), sa.ForeignKey("orders.id"), unique=True),
        sa.Column("refund_key", sa.Uuid()),
        sa.Column("refund_started_at", sa.DateTime(timezone=True)),
        sa.Column("provider_refund", sa.String(36), unique=True),
        sa.UniqueConstraint("user_id", "request_key", name="yookassa_checkout_request"),
    )
    op.create_index(
        "ix_yookassa_checkouts_customer", "yookassa_checkouts", ["user_id", "expires_at"]
    )
    op.create_index("ix_yookassa_checkouts_poll", "yookassa_checkouts", ["poll_after"])
    op.create_index(
        "ix_yookassa_checkouts_booking", "yookassa_checkouts", ["booking_start", "booking_end"]
    )
    op.drop_constraint("order_payment_status", "orders", type_="check")
    op.create_check_constraint(
        "order_payment_status",
        "orders",
        "payment_status IN ('NOT_REQUIRED','DEMO_PAID','DEMO_REFUNDED',"
        "'PAID','REFUND_PENDING','REFUNDED','REFUND_FAILED')",
    )


def downgrade() -> None:
    connection = op.get_bind()
    if connection.scalar(sa.text("SELECT EXISTS (SELECT 1 FROM yookassa_checkouts)")):
        raise RuntimeError("Disable new checkout and preserve YooKassa payment history")
    op.drop_constraint("order_payment_status", "orders", type_="check")
    op.create_check_constraint(
        "order_payment_status",
        "orders",
        "payment_status IN ('NOT_REQUIRED','DEMO_PAID','DEMO_REFUNDED')",
    )
    op.drop_table("yookassa_checkouts")
    op.drop_table("yookassa_saved_cards")
