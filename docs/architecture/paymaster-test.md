# PayMaster TEST wallet top-ups

This feature exercises Telegram Payments with synthetic MAI Food wallet funds. Customers can choose
₽100, ₽300, ₽500 or ₽1,000, or enter a whole-ruble amount from ₽100 through ₽5,000. The API uses
integer kopecks and currency `RUB`. Demo funds can only be spent on MAI Food cafeteria test orders.
They have no cash value and cannot be transferred or withdrawn.

PayMaster documents a BotFather TEST integration and test payment updates. Its public Telegram
documentation does not confirm wallet top-ups as an approved commercial use case. Use a dedicated
test bot and test payment credentials. If PayMaster declines the sandbox wallet scenario, use a
PayMaster-approved test invoice for a specific physical meal on a separate branch. This integration
has no live mode. Telegram's Bot API does not expose a provider identity or test-mode field on the
payment receipt. The deployment accepts only a BotFather token with the `:TEST:` marker. The
operator must verify that it was issued for **PayMaster TEST** for the same bot.

[PayMaster Telegram API](https://paymaster.ru/docs/ru/telegram) ·
[PayMaster sandbox setup](https://info.paymaster.ru/blog/kak-nastroit-platezhi-cherez-bota-v-telegram/) ·
[Telegram Bot Payments](https://core.telegram.org/bots/payments) ·
[Telegram Mini Apps](https://core.telegram.org/bots/webapps)

## Request flow

User Service owns Telegram identities, calls Telegram, and stores inbound receipts. Order Service
owns invoices, checkout approval, balances and the ledger. The services use a dedicated shared
secret on their private Compose network. Caddy exposes four customer wallet operations and the
existing exact POST webhook. The Mini App uses `Telegram.WebApp.openInvoice` when available and
the existing Telegram bridge otherwise. Both open the native invoice form. The bridge avoids storing
signed launch data in browser storage.

```mermaid
sequenceDiagram
    participant M as Telegram Mini App
    participant O as Order Service
    participant U as User Service
    participant T as Telegram Bot API
    M->>O: Create top-up with idempotency key
    O->>O: Save pending invoice
    O->>U: Create link for verified customer
    U->>T: createInvoiceLink with PayMaster TEST token
    T-->>M: Invoice link via User and Order services
    M->>T: Open native invoice
    T->>U: pre_checkout_query
    U->>O: Validate payer, amount, currency and invoice
    O-->>U: Persist and return approval decision
    U->>T: answerPreCheckoutQuery
    T->>U: message.successful_payment
    U->>U: Commit update receipt and delivery record
    U-->>T: HTTP 204
    U->>O: Deliver confirmed charge, retry if needed
    O->>O: Settle invoice, balance and ledger in one transaction
    M->>O: Read invoice status and wallet balance
```

## Customer API

All routes below start with `/api/v1/orders` and require a customer access token. The wallet response
contains `paymaster_test_enabled`. The four endpoints return `Cache-Control: no-store` on success.

| Method and path | Request and result |
| --- | --- |
| `POST /wallet/topups` | JSON `{"amount":30000}` plus UUID `Idempotency-Key`. Returns 201 and the owned transaction with its Telegram link. Same account, key and amount reuse the transaction. A changed amount returns 409. |
| `GET /wallet/topups` | Owned history, newest first. Optional `limit` (1–50, default 20) and `offset` (default 0). |
| `GET /wallet/topups/{id}` | Current status of an owned transaction. Foreign IDs and unknown IDs both return 404. |
| `POST /wallet/topups/{id}/invoice` | Resume an owned invoice from history. Retries use the original payment identifier and payload. A settled or awaiting-confirmation payment returns its state without reopening the invoice. |

User Service resolves the Telegram payer to the internal customer UUID. Order Service matches the
UUID, invoice payload, currency, amount, and pending state. It approves one distinct pre-checkout
query per invoice. A reused link or a different payer cannot approve another charge. The invoice
stops accepting first-time approval after 24 hours. Bot API calls and pre-checkout validation are
bounded to fit Telegram's 10-second deadline under healthy ingress. The payment form callback only
starts server status polling. [Telegram pre-checkout deadline](https://core.telegram.org/bots/api#answerprecheckoutquery)

## Storage and recovery

- Order revision `0005_paymaster_test` adds `wallet_topups` with an account-scoped idempotency key,
  a unique payload, unique Telegram and provider charge IDs, and timestamps. The state advances
  from `PENDING` to `PAID` exactly once. Closing the payment form or receiving a client-side
  failure leaves the server status pending because the provider sends no definitive failure update.
- User revision `0004_paymaster_receipts` adds a persistent receipt queue linked to the webhook
  deduplication record. The worker resumes after restart, retries temporary errors with backoff
  up to 256 seconds, and keeps rejected mismatches for investigation. It records no card data.
  Completion clears the delivery payload. Audit charge references remain in Order Service.
- An invoice row lock and unique charge IDs prevent duplicate credit. A wallet row lock protects
  the cumulative credit ceiling and reserves headroom for approved invoices. Balance, lifetime
  credits, transaction status and the single `TOPUP` ledger entry commit together. Existing
  ADMIN credits, order debits and cancellation refunds retain their ledger entries and behavior.
- Disable `PAYMASTER_TEST_ENABLED` to stop creating invoices and approving checkout. Keep the
  webhook and internal secret configured so delayed success events for prior approvals can settle.
  Inspect `telegram_payment_receipts` in `users_db` for old rows with a null outcome, high attempt
  counts or outcome `REJECTED`. Reconcile with the Order transaction and PayMaster sandbox records
  before any manual action. Never substitute an ADMIN credit for a disputed payment automatically.
  Downgrading the Order schema after a credit would discard audit data and is blocked by the
  restored ledger constraint. Use a compatible forward fix or disable the feature.

## Local development and mock testing

```bash
python3 infra/create-local-env.py
python3 infra/create-auth-env.py
docker compose up -d --wait postgres kafka
for service in user menu order notification; do
  docker compose run --build --rm --no-deps --entrypoint /app/.venv/bin/alembic \
    "${service}-service" upgrade head || exit 1
done
docker compose up --build -d --wait
```

See the [local startup guide](../../README.md#run-the-local-stack) for the rest of the stack.
To run the isolated suite with production routes, TLS, PostgreSQL and a fake Telegram Bot API, fetch
the compatibility fixture and run the test.

```bash
git fetch --no-tags origin f0202c1a1924415018236a7641df7a9623adf0f8
python3 tests/e2e/production_release.py --output /tmp/mai-food-paymaster-release.json
```

No external test credentials are needed. Plain localhost cannot receive Telegram webhooks from the
internet. For a real test, use an approved HTTPS staging hostname and the actual test bot.

## Configure a Yandex Cloud test deployment

1. In [@BotFather](https://t.me/BotFather), open **My Bots → test bot → Bot Settings → Payments**.
   Choose **PayMaster → Connect PayMaster TEST** and follow its bot instructions. Keep this provider
   token and the test bot's API token out of Git, chat and logs.
2. On the staging VM, use the deployment owner account. Keep the environment file mode `0600`.
   Generate a separate service secret and add it to both services by editing their shared
   Compose environment file. Use the same dedicated test bot for Mini App login and invoices.

```bash
cd ~/mai-stolovka
git pull --ff-only origin main
env_file="$HOME/.config/mai-food/production.env"
chmod 600 "$env_file"
openssl rand -hex 32
sudoedit "$env_file"
```

Set these assignments in the file once each. Preserve the existing database, RSA and Kitchen
settings. For a new installation start with `infra/production/env.example` and follow the
[Yandex runbook](../deployment/yandex-cloud.md).

```dotenv
TELEGRAM_BOT_TOKEN=
TELEGRAM_PAYMENT_PROVIDER_TOKEN=
TELEGRAM_WEBHOOK_SECRET=
PAYMASTER_SERVICE_SECRET=
PROD_WEBHOOK_ENABLED=true
ORDER_DEMO_PAYMENTS_ENABLED=true
PAYMASTER_TEST_ENABLED=true
```

3. Take a backup per the runbook. Start Docker, validate the config, build and validate the images,
   then deploy in the approved window. The launcher runs Alembic for User, Menu, Order and
   Notification before starting the updated services. Preserve the existing dispatcher choice by
   passing `--telegram` to both build and deploy only if live READY delivery was already approved
   for that stack. PayMaster test mode is independent of that option.

```bash
sudo systemctl start docker
sudo python3 infra/production/deploy.py --env-file "$env_file" check &&
sudo python3 infra/production/deploy.py --env-file "$env_file" build &&
sudo python3 infra/production/deploy.py --env-file "$env_file" validate &&
sudo python3 infra/production/deploy.py --env-file "$env_file" deploy &&
sudo python3 infra/production/deploy.py --env-file "$env_file" status
```

4. Set the test bot's webhook to exact POST
   `https://<staging-host>/api/v1/users/internal/v1/telegram/webhook` with the configured secret and
   subscription to `message` and `pre_checkout_query`. Confirm the bot is dedicated to staging
   before registering an endpoint. One bot can have one webhook.

```bash
python3 - "$env_file" 'https://REPLACE-WITH-STAGING-HOST/api/v1/users/internal/v1/telegram/webhook' <<'PY'
import json
from pathlib import Path
import sys
from urllib.error import URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

config = dict(
    line.split("=", 1) for line in Path(sys.argv[1]).read_text().splitlines()
    if "=" in line and not line.lstrip().startswith("#")
)
endpoint = urlparse(sys.argv[2])
if endpoint.scheme != "https" or endpoint.path != "/api/v1/users/internal/v1/telegram/webhook":
    raise SystemExit("Set the dedicated staging HTTPS webhook URL")
bot = config["TELEGRAM_BOT_TOKEN"]
body = {
    "url": endpoint.geturl(),
    "secret_token": config["TELEGRAM_WEBHOOK_SECRET"],
    "allowed_updates": ["message", "pre_checkout_query"],
    "drop_pending_updates": False,
}
try:
    with urlopen(Request(
        f"https://api.telegram.org/bot{bot}/setWebhook",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    ), timeout=12) as response:
        result = json.load(response)
except (URLError, TimeoutError, ValueError):
    raise SystemExit("Telegram did not confirm registration") from None
if result.get("ok") is not True or result.get("result") is not True:
    raise SystemExit("Telegram did not accept the webhook")
print("Webhook accepted for the configured test bot")
PY
```

Replace the URL argument with the test bot's actual approved ingress before running the command.
Use the exact public domain configured by Caddy for that isolated deployment and keep the production
bot's webhook intact. [Telegram setWebhook](https://core.telegram.org/bots/api#setwebhook)

## Diagnose outbound Telegram connectivity

A top-up may appear in history with no invoice after Telegram egress fails. The Mini App shows
**Счёт не создан** and offers **Повторить выпуск счёта**. Retrying from history keeps the original
transaction and payment payload. Creating the invoice never credits the wallet.

The User container needs outbound HTTPS to `api.telegram.org:443` for both `createInvoiceLink`
and `answerPreCheckoutQuery`. If that destination is unreachable from the VM, configure an
operator-managed HTTP(S) CONNECT proxy reachable from the User container. Set the optional
`PAYMASTER_TELEGRAM_PROXY_URL` in the protected environment file. Use an explicit port and keep
any proxy credentials out of chat and Git. The setting applies only to the User Service's Bot API
calls for payments. TLS verification for Telegram stays enabled and internal Order calls remain
direct. An empty value uses the VM's usual route.

After rolling out the changed User Service configuration, run the following from the VM checkout.
It reports only a safe outcome. This check reads webhook information without modifying it or
creating an invoice.

```bash
env_file="$HOME/.config/mai-food/production.env"
sudo docker compose --project-name mai-food-prod --env-file "$env_file" \
  -f docker-compose.yml -f docker-compose.prod.yml exec -T user-service /app/.venv/bin/python - <<'PYTHON'
import os

import httpx

token = os.environ.get("APP_TELEGRAM_BOT_TOKEN")
proxy = os.environ.get("APP_PAYMASTER_TELEGRAM_PROXY_URL") or None
if not token:
    raise SystemExit("Set the test bot token")
try:
    with httpx.Client(proxy=proxy, timeout=6, trust_env=False) as client:
        response = client.get(f"https://api.telegram.org/bot{token}/getWebhookInfo")
        result = response.json()
except (httpx.HTTPError, ValueError):
    raise SystemExit("Telegram Bot API is unreachable or returned an invalid reply") from None
if not response.is_success or result.get("ok") is not True:
    raise SystemExit("Telegram rejected the bot credentials or the request")
webhook = result["result"]
allowed = webhook.get("allowed_updates") or []
if not webhook.get("url", "").endswith("/api/v1/users/internal/v1/telegram/webhook"):
    raise SystemExit("The bot webhook is missing or uses a different route")
if allowed and not {"message", "pre_checkout_query"}.issubset(allowed):
    raise SystemExit("The bot webhook does not accept both payment update types")
print("Bot API reachable; payment webhook route and update types confirmed")
PYTHON
```

## Manual acceptance

1. Launch the Mini App from the test bot, open checkout, tap **Пополнить**, and verify the initial
   balance, preset amounts, custom range and test disclosure.
2. Open a ₽300 invoice and close it. Verify that the balance stays the same. Open a new invoice,
   pay with PayMaster's designated sandbox credentials, and verify that the history changes to
   **Зачислено** only after the server confirms it.
3. Confirm that the wallet increases by exactly ₽300, including after closing and reopening the
   Mini App. Verify a second Telegram account cannot view that transaction.
4. Place a test meal order using the demo funds. Cancel while eligible and verify the original
   amount returns to the demo wallet.
5. Check the webhook for delivery errors and the User receipt backlog. Record device, Telegram
   client version, exact commit, and results. The repository tests mock Telegram and cannot establish
   that the real PayMaster TEST bot has accepted this flow.
