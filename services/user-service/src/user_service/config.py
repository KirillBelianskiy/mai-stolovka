import re

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="APP_", extra="ignore")

    database_url: SecretStr | None = None
    readiness_timeout_seconds: float = Field(default=2.0, gt=0, le=10)
    kafka_bootstrap_servers: str = "localhost:9092"

    jwt_public_key_base64: SecretStr | None = None
    jwt_issuer: str = "mai-food-users"
    jwt_audience: str = "mai-food-api"
    jwt_key_id: str = "local-v1"
    jwt_private_key_base64: SecretStr | None = None
    access_token_ttl_seconds: int = Field(default=900, ge=60, le=900)
    telegram_bot_token: SecretStr | None = None
    telegram_init_data_max_age_seconds: int = Field(default=300, ge=30, le=3600)
    session_cookie_allowed_origins: str = "http://localhost:8080,http://localhost:3000"
    notification_service_public_key_base64: SecretStr | None = None
    notification_service_issuer: str = "mai-food-notification"
    notification_service_audience: str = "mai-food-user"
    notification_service_key_id: str = "notification-v1"
    telegram_webhook_secret: SecretStr | None = None
    paymaster_test_enabled: bool = False
    paymaster_service_secret: SecretStr | None = None
    telegram_payment_provider_token: SecretStr | None = None
    paymaster_telegram_proxy_url: SecretStr | None = None
    payment_order_base_url: str = "http://order-service:8000"

    @property
    def paymaster_available(self) -> bool:
        provider = self.telegram_payment_provider_token
        bot = self.telegram_bot_token
        key = self.paymaster_service_secret
        webhook = self.telegram_webhook_secret
        return (
            self.paymaster_test_enabled
            and provider is not None
            and re.fullmatch(r"[0-9]+:TEST:[A-Za-z0-9_-]+", provider.get_secret_value()) is not None
            and bot is not None
            and re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]{20,}", bot.get_secret_value()) is not None
            and key is not None
            and len(key.get_secret_value()) >= 64
            and webhook is not None
            and bool(webhook.get_secret_value())
        )

    root_path: str = "/api/v1/users"

    @property
    def allowed_session_origins(self) -> frozenset[str]:
        return frozenset(
            origin.strip()
            for origin in self.session_cookie_allowed_origins.split(",")
            if origin.strip()
        )
