"""Persist PayMaster test invoices and their wallet ledger entries."""

import sqlalchemy as sa
from alembic import op

revision = "0005_paymaster_test"
down_revision = "0004_weekly_booking"


def upgrade() -> None:
    op.create_table(
        "wallet_topups",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("amount", sa.Integer(), nullable=False),
        sa.Column("currency", sa.String(3), server_default="RUB", nullable=False),
        sa.Column("provider", sa.String(20), server_default="PAYMASTER_TEST", nullable=False),
        sa.Column("status", sa.String(7), server_default="PENDING", nullable=False),
        sa.Column("invoice_payload", sa.String(64), nullable=False, unique=True),
        sa.Column("invoice_url", sa.String(256)),
        sa.Column("idempotency_key", sa.Uuid(), nullable=False),
        sa.Column("pre_checkout_query_id", sa.String(256)),
        sa.Column("telegram_payment_charge_id", sa.String(256), unique=True),
        sa.Column("provider_payment_charge_id", sa.String(256), unique=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("paid_at", sa.DateTime(timezone=True)),
        sa.UniqueConstraint("user_id", "idempotency_key", name="wallet_topup_client_key"),
        sa.CheckConstraint("amount BETWEEN 10000 AND 500000", name="wallet_topup_amount"),
        sa.CheckConstraint(
            "currency = 'RUB' AND provider = 'PAYMASTER_TEST'", name="wallet_topup_provider"
        ),
        sa.CheckConstraint(
            "(status = 'PENDING' AND paid_at IS NULL AND telegram_payment_charge_id IS NULL "
            "AND provider_payment_charge_id IS NULL) OR "
            "(status = 'PAID' AND paid_at IS NOT NULL AND telegram_payment_charge_id IS NOT NULL "
            "AND provider_payment_charge_id IS NOT NULL AND pre_checkout_query_id IS NOT NULL)",
            name="wallet_topup_status",
        ),
    )
    op.create_index("ix_wallet_topups_user_id", "wallet_topups", ["user_id"])
    op.add_column(
        "demo_ledger",
        sa.Column("topup_id", sa.Uuid(), sa.ForeignKey("wallet_topups.id", ondelete="RESTRICT")),
    )
    op.create_unique_constraint("demo_ledger_topup_id_key", "demo_ledger", ["topup_id"])
    op.drop_constraint("demo_ledger_kind", "demo_ledger", type_="check")
    op.drop_constraint("demo_ledger_reference", "demo_ledger", type_="check")
    op.create_check_constraint(
        "demo_ledger_kind", "demo_ledger", "kind IN ('CREDIT','DEBIT','REFUND','TOPUP')"
    )
    op.create_check_constraint(
        "demo_ledger_reference",
        "demo_ledger",
        "(kind = 'CREDIT' AND credit_key IS NOT NULL AND order_id IS NULL "
        "AND actor_id IS NOT NULL AND topup_id IS NULL AND amount > 0) OR "
        "(kind IN ('DEBIT','REFUND') AND order_id IS NOT NULL AND credit_key IS NULL "
        "AND topup_id IS NULL) OR "
        "(kind = 'TOPUP' AND topup_id IS NOT NULL AND order_id IS NULL "
        "AND credit_key IS NULL AND actor_id IS NULL AND amount > 0)",
    )


def downgrade() -> None:
    # The restored constraints reject downgrades when a TOPUP ledger entry already exists.
    op.drop_constraint("demo_ledger_kind", "demo_ledger", type_="check")
    op.drop_constraint("demo_ledger_reference", "demo_ledger", type_="check")
    op.create_check_constraint(
        "demo_ledger_kind", "demo_ledger", "kind IN ('CREDIT','DEBIT','REFUND')"
    )
    op.create_check_constraint(
        "demo_ledger_reference",
        "demo_ledger",
        "(kind = 'CREDIT' AND credit_key IS NOT NULL AND order_id IS NULL "
        "AND actor_id IS NOT NULL AND amount > 0) OR "
        "(kind IN ('DEBIT','REFUND') AND order_id IS NOT NULL AND credit_key IS NULL)",
    )
    op.drop_column("demo_ledger", "topup_id")
    op.drop_table("wallet_topups")
