"""Store confirmed Telegram payments until Order Service settles them."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0004_paymaster_receipts"
down_revision = "0003_recipient_permissions"


def upgrade() -> None:
    op.create_table(
        "telegram_payment_receipts",
        sa.Column(
            "update_id",
            sa.BigInteger(),
            sa.ForeignKey("telegram_update_receipts.update_id", ondelete="RESTRICT"),
            primary_key=True,
        ),
        sa.Column("payload", JSONB(), nullable=False),
        sa.Column("attempts", sa.Integer(), server_default="0", nullable=False),
        sa.Column(
            "retry_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("outcome", sa.String(9)),
    )
    op.create_index(
        "telegram_pending_payments",
        "telegram_payment_receipts",
        ["retry_at"],
        postgresql_where=sa.text("outcome IS NULL"),
    )


def downgrade() -> None:
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM telegram_payment_receipts WHERE outcome IS NULL) THEN
                RAISE EXCEPTION 'Cannot remove pending Telegram payment receipts';
            END IF;
        END $$
    """)
    op.drop_table("telegram_payment_receipts")
