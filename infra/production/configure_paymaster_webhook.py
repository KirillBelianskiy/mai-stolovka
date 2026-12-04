"""Check or register a test payment webhook using the deployed User Service environment."""

import argparse
import os
import re
from urllib.parse import urlsplit

WEBHOOK_PATH = "/api/v1/users/internal/v1/telegram/webhook"
PAYMENT_UPDATES = {"message", "pre_checkout_query"}


def validate_endpoint(endpoint: str) -> None:
    url = urlsplit(endpoint)
    if (
        url.scheme != "https"
        or not url.hostname
        or url.username is not None
        or url.password is not None
        or url.port not in (None, 443)
        or url.path != WEBHOOK_PATH
        or url.query
        or url.fragment
    ):
        raise ValueError("Use the exact project HTTPS Telegram webhook URL")


def configure(call, endpoint: str, secret: str, *, register: bool, preflight) -> None:
    old = call("getWebhookInfo", {})
    if not isinstance(old, dict):
        raise ValueError("Telegram returned invalid webhook information")
    previous = old.get("url") or ""
    allowed = set(old.get("allowed_updates") or [])
    if register:
        if previous and previous != endpoint:
            raise ValueError("The bot already uses a different webhook; it was not changed")
        preflight(endpoint, secret)
        body = {"url": endpoint, "secret_token": secret, "drop_pending_updates": False}
        # Preserve Telegram's default subscription when refreshing an existing webhook.
        if not previous or allowed:
            body["allowed_updates"] = sorted(allowed | PAYMENT_UPDATES)
        if call("setWebhook", body) is not True:
            raise ValueError("Telegram did not confirm webhook registration")
        old = call("getWebhookInfo", {})
        if not isinstance(old, dict):
            raise ValueError("Telegram returned invalid webhook information")
        allowed = set(old.get("allowed_updates") or [])
    if old.get("url") != endpoint:
        raise ValueError("The expected payment webhook is missing or uses a different route")
    if allowed and not PAYMENT_UPDATES.issubset(allowed):
        raise ValueError("Telegram does not report both payment update types")


def main() -> None:
    import httpx

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("endpoint")
    parser.add_argument("--register", action="store_true", help="Register or refresh this webhook")
    args = parser.parse_args()
    try:
        validate_endpoint(args.endpoint)
    except ValueError:
        parser.error("Use the exact project HTTPS Telegram webhook URL")

    token = os.getenv("APP_TELEGRAM_BOT_TOKEN", "")
    secret = os.getenv("APP_TELEGRAM_WEBHOOK_SECRET", "")
    provider = os.getenv("APP_TELEGRAM_PAYMENT_PROVIDER_TOKEN", "")
    proxy = os.getenv("APP_PAYMASTER_TELEGRAM_PROXY_URL") or None
    if not token or not secret:
        raise SystemExit("Configure the bot token and webhook secret in User Service")
    if args.register and (
        os.getenv("APP_PAYMASTER_TEST_ENABLED", "").lower() != "true"
        or not re.fullmatch(r"[0-9]+:TEST:[A-Za-z0-9_-]+", provider)
    ):
        raise SystemExit("Webhook registration requires configured PayMaster TEST mode")

    def preflight(endpoint, webhook_secret):
        try:
            with httpx.Client(timeout=6, trust_env=False) as direct:
                anonymous = direct.post(endpoint, json={})
                authorized = direct.post(
                    endpoint,
                    json={},
                    headers={"X-Telegram-Bot-Api-Secret-Token": webhook_secret},
                )
        except httpx.HTTPError:
            raise ValueError("Cannot reach the project's public webhook route") from None
        if (anonymous.status_code, authorized.status_code) != (403, 422):
            raise ValueError("Public webhook did not pass secret and payload validation")

    try:
        telegram = httpx.Client(proxy=proxy, timeout=7, trust_env=False)
    except (ValueError, httpx.InvalidURL):
        raise SystemExit("The Telegram proxy URL is invalid") from None

    with telegram:

        def call(method, body):
            try:
                response = telegram.post(f"https://api.telegram.org/bot{token}/{method}", json=body)
                payload = response.json()
            except (httpx.HTTPError, ValueError):
                raise ValueError(f"{method}: Telegram transport or response error") from None
            if (
                not response.is_success
                or not isinstance(payload, dict)
                or payload.get("ok") is not True
            ):
                raise ValueError(
                    f"{method}: Telegram rejected the request (HTTP {response.status_code})"
                )
            return payload.get("result")

        try:
            configure(call, args.endpoint, secret, register=args.register, preflight=preflight)
        except ValueError as error:
            raise SystemExit(str(error)) from None
    print("Telegram Bot API reachable; payment webhook and update types verified")


if __name__ == "__main__":
    main()
