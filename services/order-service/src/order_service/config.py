from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="APP_", extra="ignore")

    database_url: SecretStr | None = None
    readiness_timeout_seconds: float = Field(default=2.0, gt=0, le=10)
    kafka_bootstrap_servers: str = "localhost:9092"
    demo_payments_enabled: bool = False
    yookassa_test_enabled: bool = False
    yookassa_test_shop_id: str | None = Field(default=None, pattern=r"^[0-9]*$", max_length=32)
    yookassa_test_secret: SecretStr | None = None

    @property
    def yookassa_ready(self) -> bool:
        return bool(
            self.yookassa_test_shop_id
            and self.yookassa_test_secret
            and self.yookassa_test_secret.get_secret_value().startswith("test_")
        )

    paymaster_test_enabled: bool = False
    paymaster_service_secret: SecretStr | None = None
    payment_user_base_url: str = "http://user-service:8000"

    @property
    def paymaster_available(self) -> bool:
        return (
            not self.yookassa_test_enabled
            and self.paymaster_test_enabled
            and self.demo_payments_enabled
            and self.paymaster_service_secret is not None
            and len(self.paymaster_service_secret.get_secret_value()) >= 64
        )

    jwt_public_key_base64: SecretStr | None = None
    jwt_issuer: str = "mai-food-users"
    jwt_audience: str = "mai-food-api"
    jwt_key_id: str = "local-v1"
    root_path: str = "/api/v1/orders"
    menu_base_url: str = "http://menu-service:8000"
    menu_timeout_seconds: float = Field(default=2.0, gt=0, le=10)
    snapshot_max_age_seconds: float = Field(default=5.0, gt=0, le=30)
    transaction_lock_timeout_ms: int = Field(default=1000, ge=10, le=5000)
    transaction_statement_timeout_ms: int = Field(default=3000, ge=100, le=10000)

    outbox_topic: str = Field(default="orders.events.v1", min_length=1, max_length=249)
    outbox_poll_seconds: float = Field(default=1.0, gt=0, le=30)
    outbox_send_timeout_seconds: float = Field(default=30.0, gt=0, le=120)
    outbox_shutdown_timeout_seconds: float = Field(default=5.0, gt=0, le=30)
    outbox_guard_interval_seconds: float = Field(default=1.0, gt=0, le=5)
    outbox_metrics_interval_seconds: float = Field(default=30.0, gt=0, le=300)
    outbox_backlog_alert_seconds: float = Field(default=60.0, gt=0, le=86400)
    outbox_retry_alert_seconds: float = Field(default=300.0, gt=0, le=86400)
