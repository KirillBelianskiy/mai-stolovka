"""Weekly service templates and immutable flexible booking times alongside legacy slots."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0004_weekly_booking"
down_revision = "0003_dish_stock"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "weekly_templates",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("opens_at", sa.String(5), nullable=False),
        sa.Column("closes_at", sa.String(5), nullable=False),
        sa.Column("weekdays", postgresql.JSONB(), nullable=False),
        sa.Column("capacity", sa.Integer(), nullable=False),
        sa.Column("default_duration_minutes", sa.Integer(), nullable=False),
        sa.Column("max_duration_minutes", sa.Integer(), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("exceptions", postgresql.JSONB(), nullable=False),
        sa.CheckConstraint("opens_at < closes_at", name="template_time_order"),
        sa.CheckConstraint("capacity > 0", name="template_positive_capacity"),
        sa.CheckConstraint(
            "default_duration_minutes > 0 AND default_duration_minutes <= max_duration_minutes",
            name="template_durations",
        ),
    )
    op.add_column("orders", sa.Column("booking_start", sa.DateTime(timezone=True)))
    op.add_column("orders", sa.Column("booking_end", sa.DateTime(timezone=True)))
    op.add_column("orders", sa.Column("fulfillment_type", sa.String(8)))
    op.alter_column("orders", "slot_id", nullable=True)
    op.create_check_constraint(
        "order_booking_shape",
        "orders",
        "(fulfillment_type IS NULL AND slot_id IS NOT NULL "
        "AND booking_start IS NULL AND booking_end IS NULL) OR "
        "(fulfillment_type IS NOT NULL AND slot_id IS NULL AND booking_start IS NOT NULL "
        "AND ((fulfillment_type = 'TAKEAWAY' AND booking_end IS NULL) OR "
        "(fulfillment_type = 'DINE_IN' AND booking_end IS NOT NULL "
        "AND booking_start < booking_end)))",
    )
    op.create_index("ix_orders_booking_start", "orders", ["booking_start"])


def downgrade() -> None:
    # Fail before removing any booking data when flexible orders cannot fit the legacy schema.
    op.alter_column("orders", "slot_id", nullable=False)
    op.drop_constraint("order_booking_shape", "orders", type_="check")
    op.drop_index("ix_orders_booking_start", table_name="orders")
    op.drop_column("orders", "fulfillment_type")
    op.drop_column("orders", "booking_end")
    op.drop_column("orders", "booking_start")
    op.drop_table("weekly_templates")
