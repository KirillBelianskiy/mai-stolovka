<h1 align="center"><img src="docs/design/mai-food-header.svg" width="100%" alt="MAI Food — Order lunch before the break."></h1>

<p align="center">
  <a href="https://github.com/KirillBelianskiy/mai-stolovka/actions/workflows/checks.yml"><img alt="Checks on main" src="https://github.com/KirillBelianskiy/mai-stolovka/actions/workflows/checks.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/KirillBelianskiy/mai-stolovka/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/KirillBelianskiy/mai-stolovka?color=2055ef"></a>
  <a href="LICENSE"><img alt="All rights reserved" src="https://img.shields.io/badge/Rights-Reserved-163a92"></a>
  <a href="https://t.me/mai_stolovka_bot"><img alt="Open Telegram bot" src="https://img.shields.io/badge/Telegram-Mini_App-168acd?logo=telegram&amp;logoColor=white"></a>
</p>

<p align="center">
  <a href="#run-the-local-stack"><b>Run locally</b></a> ·
  <a href="docs/stages/stage-5-ui-completeness.md#reproduce">Try the demo</a> ·
  <a href="MAI-Food-Final.pptx">Project slides</a> ·
  <a href="docs/architecture/overview.md">Architecture</a> ·
  <a href="docs/deployment/yandex-cloud.md">Deployment</a>
</p>

**MAI Food** lets students pre-order lunch in Telegram and collect it between classes.
Cafeteria staff manage pickup times, menus and the order queue in the Kitchen app.

| <img src="apps/telegram-mini-app/public/design/mai-eda/order-pending.webp" alt="Order received" width="260"> | <img src="apps/telegram-mini-app/public/design/mai-eda/order-preparing.webp" alt="Meal in preparation" width="260"> | <img src="apps/telegram-mini-app/public/design/mai-eda/order-ready.webp" alt="Meal ready for pickup" width="260"> |
| :--- | :--- | :--- |
| **Order** · Pick dishes and a time. | **Prepare** · Staff accept the order and cook it. | **Collect** · Check the status and pick up lunch. |

## Run the local stack

Install Docker with Compose v2, Python 3.12 and OpenSSL. From the repository root, start the demo with sample dishes and a simulated Telegram login.

```sh
python3 infra/local-demo.py up --open
```

The demo opens the Mini App on port 8180. Open [Kitchen](http://localhost:8181) for the staff view.
Run `python3 infra/local-demo.py login --open` for a fresh login or `python3 infra/local-demo.py down` to stop the demo.

<details>
<summary><b>Start an empty stack instead</b> · ports 8080 and 8081</summary>

Run once from a fresh checkout. Keep the generated `.env` private.

```sh
python3 infra/create-local-env.py
python3 infra/create-auth-env.py
docker compose config --quiet
docker compose up --build --wait --wait-timeout 300
docker compose run --rm --no-deps --entrypoint /app/.venv/bin/alembic user-service upgrade head
docker compose run --rm --no-deps --entrypoint /app/.venv/bin/alembic menu-service upgrade head
docker compose run --rm --no-deps --entrypoint /app/.venv/bin/alembic order-service upgrade head
docker compose run --rm --no-deps --entrypoint /app/.venv/bin/alembic notification-service upgrade head
```

Open the [Mini App](http://localhost:8080) or [Kitchen](http://localhost:8081).
See [setup and troubleshooting](docs/local-development.md) for credentials, health checks and migrations.

</details>

## How orders reach the kitchen

```mermaid
flowchart LR
    A[Telegram Mini App] -->|Place order| O[Order API]
    K[Kitchen app] <-->|Read and update orders| O
    O -->|One transaction| D[(PostgreSQL)]
    D -->|Outbox worker| B[Kafka]
    B --> W[WebSocket service]
    W -.->|Refresh queue| K
    B --> N[Notification service]
    N -.->|Ready for pickup| T[Telegram bot]
```

Both apps read order status through REST. The demo starts the event workers.
The empty stack requires [worker setup](docs/stages/stage-4-outbox.md). Real Telegram notifications require a configured bot.

## Developer links

| Area | Resources |
| --- | --- |
| Apps | [Mini App](apps/telegram-mini-app) · [Kitchen](apps/kitchen-app) · [YooKassa test checkout](docs/deployment/yookassa-test.md) |
| Services | [User](services/user-service) · [Menu](services/menu-service) · [Order](services/order-service) · [Notification](services/notification-service) · [WebSocket](services/websocket-service) |
| Development | [Backend](docs/local-development.md#backend-development-and-checks) · [Frontend](docs/local-development.md#frontend-development-and-checks) · [Tests](docs/local-development.md#contract-checks-and-ci) · [Troubleshooting](docs/local-development.md#troubleshooting) |
| Release | [Container images](docs/local-development.md#release-containers) · [Verification](docs/verification-caddy-release.md) · [Pilot checklist](docs/deployment/operations/readiness-runbook.md) |

## Permissions

**All rights reserved.** [Request permission](https://github.com/KirillBelianskiy/mai-stolovka/issues/new?title=Permission%20request) before reusing original project material.
See the [terms](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
