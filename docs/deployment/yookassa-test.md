# YooKassa TEST checkout

Use a separate YooKassa TEST merchant, staging databases, and a dedicated Telegram bot. Only use
the payment details listed in YooKassa's TEST documentation. Keep shop credentials in the
operator's staging environment or secret store.

## Enable the test path

1. Confirm with the bot owner that the Mini App opens on the staging customer hostname. The
   native invoice comparison can be checked in BotFather under **Payments → ЮKassa: тест**.
   `@YooKassaTestBot` is the merchant setup bot and `@YooKassaTestShopBot` is the buyer demo.
   The direct API uses its own shop ID and TEST secret. It does not need the native provider token.
2. Apply the normal Order Service migrations through `0006_yookassa_checkout`. Keep the old
   PayMaster Telegram route and settlement secrets where there are previously approved invoices.
3. Set `YOOKASSA_TEST_SHOP_ID` and `YOOKASSA_TEST_SECRET` on Order Service through the staging
   environment and confirm outbound TLS to `api.yookassa.ru`. Use the shop's `test_` key. Keep
   the same merchant configured for the lifetime of its unresolved payment and refund rows.
4. Enable `STAGING_YOOKASSA_WEBHOOK_ENABLED=true` for the Mac staging ingress. If staging uses
   the production Caddy template, its equivalent flag is `PROD_YOOKASSA_WEBHOOK_ENABLED`.
   Register `https://<staging-customer-host>/api/v1/orders/internal/v1/yookassa/webhook` in the
   TEST shop for `payment.succeeded` and `payment.canceled`. Forward the exact HTTPS route
   without rewriting the body. The production-style listener accepts provider source ranges,
   so it must see the provider peer address. Mac staging ingress binds loopback and gets the
   request through its staging tunnel. Both paths verify payment state with the provider API.
   Refund reconciliation uses server-side reads and survives missed notifications.
5. Turn on `YOOKASSA_TEST_ENABLED=true` in staging. Confirm ordinary new order creation demands
   direct checkout. Existing eligible PayMaster receipts still settle against their original
   invoices even though new PayMaster checkout approvals are disabled in Order Service.

The Mini App uses YooKassa's standard embedded form. In TEST, the form can display a YooMoney
option alongside the bank card option. Order Service accepts only verified bank card payments.
Conditional saving happens in the YooKassa form. The app
holds stock and booking capacity for up to five minutes, capped at booking start. If a verified
charge arrives after the hold expires or is released, it queues a full refund and leaves Kitchen
without an order for that attempt. Free orders skip the provider and keep the existing unpaid
order evidence label.

## Verify with fake services

Run the Order Service suite with a fresh migrated PostgreSQL database using
`MAI_TEST_DATABASE_URL`. Its YooKassa integration suite injects a fake API through HTTPX and
uses the real REST routes, database, staff reads, and outbox. Test cases cover replay,
competing holds, paid visibility, saved-method ownership and removal, cancellation, refunds,
and a lost create response. The Mini App component tests cover the Russian selector, method
removal, and pending-to-paid transition. Run the existing production-style release suite for
gateway routing and legacy PayMaster and Telegram behavior.

## Owner-run TEST smoke

Record the branch commit, platform and Telegram client version, and sanitized results.

- On Telegram iOS and Android, open checkout with a new test account. Verify a safe-area-aware
  footer and a selector containing only «Новая карта». Open the YooKassa form and confirm it
  offers bank card entry, including after any validation failure.
- Pay with saving declined. Check that the paid order appears once in Kitchen and that the
  card list stays empty. Repeat with explicit saving and check that only the correct mask and
  scheme appear after reopening the Mini App.
- Pay for a new order with the saved card. Remove the card, reopen checkout, and check that it
  stays removed. Verify that a different test account never sees that card.
- Exercise declined payment, returning before paying, cancellation, pending refresh, and
  retry. After canceling or leaving a hold to expire, reopen checkout in the same account and
  place a new order with the same cart. Confirm late payment for the released hold is refunded
  in the TEST shop and creates no staff order. Cancel an eligible paid order and verify its refund.
- Compare YooKassa payment and refund statuses with the app. Remove card details, credentials,
  confirmation tokens, and raw payloads from evidence.

## Rollback and recovery

Set `YOOKASSA_TEST_ENABLED=false` to disable new direct checkout while keeping the TEST shop
credentials, webhook, and worker in place. Keep Order Service on a schema-compatible build.
Do not downgrade the schema or remove the TEST merchant until pending payment and refund work
has been reconciled. The earlier unpaid or demo flow depends on the existing demo setting.

The worker retries ambiguous submissions with the original idempotency key before hold expiry.
After release it uses only verified reads to look for an unknown payment ID. If an unknown
payment or refund reaches the end of automatic reconciliation, or a refund is rejected,
use the checkout reference and test shop records to investigate. Avoid issuing an independent
refund while the first refund result is still ambiguous. Keep the checkout in review until
the provider outcome is established.

[Official TEST guide](https://yookassa.ru/developers/payment-acceptance/testing-and-going-live/testing) ·
[Widget methods](https://yookassa.ru/developers/payment-acceptance/integration-scenarios/widget/additional-settings/separate-payment-methods) ·
[Webhooks](https://yookassa.ru/developers/using-api/webhooks)
