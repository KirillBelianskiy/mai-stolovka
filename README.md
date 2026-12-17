<h1 align="center"><img src="docs/design/mai-food-header.svg" width="100%" alt="MAI Food — Order lunch before the break."></h1>

<p align="center">
  <a href="https://github.com/KirillBelianskiy/mai-stolovka/actions/workflows/checks.yml"><img alt="Checks on main" src="https://github.com/KirillBelianskiy/mai-stolovka/actions/workflows/checks.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/KirillBelianskiy/mai-stolovka/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/KirillBelianskiy/mai-stolovka?color=2055ef"></a>
  <a href="https://t.me/mai_stolovka_bot"><img alt="Open Telegram bot" src="https://img.shields.io/badge/Telegram-Mini_App-168acd?logo=telegram&amp;logoColor=white"></a>
</p>

<p align="center">
  <a href="#run-the-local-stack"><b>Run locally</b></a> ·
  <a href="docs/stages/stage-5-ui-completeness.md#reproduce">Try the demo</a> ·
  <a href="MAI-Food-Final.pptx">Project slides</a> ·
  <a href="docs/architecture/overview.md">Architecture</a> ·
  <a href="docs/deployment/yandex-cloud.md">Deployment</a>
</p>

Students use the Russian-language **Telegram Mini App** to choose dishes and a pickup time.
Cafeteria staff use the **Kitchen app** to manage the menu, set capacity and prepare orders
in pickup order. Both apps show the same order as it moves through the kitchen.

| <img src="apps/telegram-mini-app/public/design/mai-eda/order-pending.webp" alt="Order received" width="260"> | <img src="apps/telegram-mini-app/public/design/mai-eda/order-preparing.webp" alt="Meal in preparation" width="260"> | <img src="apps/telegram-mini-app/public/design/mai-eda/order-ready.webp" alt="Meal ready for pickup" width="260"> |
| :--- | :--- | :--- |
| **01 · Order** | **02 · Prepare** | **03 · Pick up** |
| Choose a meal, dine in or take away, and book an available time. | Staff accept the order and update its status as they cook. | Students check the status in Telegram. Staff mark the order as collected. |

> **Final project MVP.** The team tested the ordering flow internally. Checkout uses test payments.
> See the [YooKassa test guide](docs/deployment/yookassa-test.md) for staging configuration.

## Start here

| Goal | Guide |
| --- | --- |
| Explore both apps with sample dishes and staff accounts | [Seeded demo](docs/stages/stage-5-ui-completeness.md#reproduce) · ports 8180 and 8181 |
| Start with your own local data | [Prerequisites](#prerequisites) and [Compose setup](#run-the-local-stack) · ports 8080 and 8081 |
| Work on the code | [Backend](#backend-development-and-checks) · [Frontend](#frontend-development-and-checks) · [Contracts and CI](#contract-checks-and-ci) |
| Check a deployment | [Release checks](docs/verification-caddy-release.md) · [Pilot readiness](docs/deployment/operations/readiness-runbook.md) · [Troubleshooting](#troubleshooting-and-next-work) |

## Project layout

Caddy serves two static Next.js apps and forwards same-origin API calls to five Python services.
The Order service records each change and its outgoing events in one PostgreSQL transaction.
Kafka carries events to workers. An authenticated WebSocket tells the Kitchen app when to refresh
the queue. The app reads the current order from the REST API.

| Directory | Responsibility |
| --- | --- |
| [Mini App](apps/telegram-mini-app) · [Kitchen](apps/kitchen-app) | Customer and staff interfaces |
| [User](services/user-service) · [Menu](services/menu-service) | Telegram login, browser sessions, profiles and menu availability |
| [Order](services/order-service) | Booking capacity, orders, demo wallet and transactional outbox |
| [Notification](services/notification-service) · [WebSocket](services/websocket-service) | Telegram pickup notifications and staff queue updates |
| [Contracts](packages/contracts) · [Tests](tests) | Event schemas, examples and integration checks |
| [Infrastructure](infra) · [Workflows](.github/workflows) | Database provisioning, Caddy, CI and release builds |

**Design docs** · [Data ownership](docs/architecture/data-ownership.md) · [Order lifecycle](docs/architecture/order-lifecycle.md) · [Events](docs/architecture/events.md) · [Open decisions](docs/architecture/open-questions.md)

**Implementation history** · [Stage 1](docs/verification.md) · [Stage 2](docs/verification-stage2.md) · [Stage 3](docs/verification-stage3.md)

## Prerequisites

- Docker Engine/Desktop with Compose v2, running and available to your terminal.
- Python 3.12 and uv 0.9.5 for host backend development and contract checks.
- Node.js 22 and npm 10+ for host frontend development.

Each service owns its lockfile and `.venv`. The root Python environment contains only contract and
repository checking tools. Do not use the old PyCharm environment for service dependencies.
The root npm workspace has one lockfile. Container image tags are explicit releases, not `latest`.

## Run the local stack

For a pre-populated, isolated demonstration with synthetic Telegram sign-in, six photographed
dishes and staff accounts, follow the [UI demo launch guide](docs/stages/stage-5-ui-completeness.md#reproduce).
It uses ports 8180/8181 and a dedicated Compose project. The lower-level setup below uses 8080/8081.

### 1. Start the services and apply migrations

Run these commands from the repository root.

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

The environment helper creates an ignored `.env` with five independent random local passwords and
refuses to overwrite an existing file. Alternatively, copy `.env.example` and fill every empty
password using separate `openssl rand -hex 24` outputs. Use hexadecimal passwords because Compose
embeds service credentials in database URLs. `.env.example` contains no credentials. Never commit
`.env`, render the full resolved Compose configuration into public logs, or reuse local credentials
for deployment.

### 2. Open the apps and check readiness

- Mini App: <http://localhost:8080>
- Kitchen App: <http://localhost:8081>
- Sample liveness: <http://localhost:8080/health/user/live>
- Sample readiness: <http://localhost:8080/health/order/ready>
- PostgreSQL host listener: `localhost:5432`
- Kafka host bootstrap: `localhost:9092`; container bootstrap: `kafka:29092`

Ports can be changed in `.env`. Both app origins expose the API prefixes described in the
architecture overview. Kitchen WebSocket connections require an allowed Origin and a staff JWT
in the first message. PostgreSQL-backed readiness uses bounded database queries. With Kafka
hints enabled, WebSocket readiness also requires its consumer assignment; an HTTP 200 alone
does not prove notification delivery.

### 3. Run the smoke tests and stop the stack

```sh
docker compose ps
docker compose logs --tail 100 user-service
python3 -m unittest discover -s tests/smoke -v
docker compose down
```

The smoke suite discovers published proxy ports and checks both screens, five services, API
forwarding, reserved WebSocket path, database role isolation, Kafka readiness, current
Alembic schemas, a temporary staff-login/admin-menu flow, and order creation/replay/pricing/cancellation/lifecycle/Outbox persistence. It requires the complete running stack. Fixtures are removed afterward.

PostgreSQL and Kafka data survive `down`. **Destructive reset for disposable local data only:**
`docker compose down --volumes --remove-orphans` permanently removes their volumes. Initialization
scripts run only on the first empty PostgreSQL volume. Editing `.env` after initialization does not
rotate existing database passwords. Rotate them in PostgreSQL explicitly if data must be preserved.

Kafka's plaintext, single-node configuration and the bootstrap DB administrator are local-only.
No Kafka consumers or workers are started by the default stack. Order Service persists events in
PostgreSQL; the explicit opt-in Outbox worker can publish them after topic provisioning. Read
[the worker instructions](docs/stages/stage-4-outbox.md) before launch. The
[development topic tool](docs/stages/stage-4-topic-operations.md) plans explicit provisioning
and checks existing settings. Production and Mac staging launch the reviewed workers explicitly.
Real Telegram access requires HTTPS, bot configuration, and recipient permission.

For the isolated Mac deployment workstream, see [Mac staging](docs/deployment/mac-staging.md).

PayMaster TEST wallet top-ups are disabled by default. See the
[PayMaster TEST integration guide](docs/architecture/paymaster-test.md) for setup and acceptance.

## Backend development and checks

Example for User Service; repeat in each of the five service directories:

```sh
cd services/user-service
uv sync --frozen
uv run --frozen ruff check .
uv run --frozen ruff format --check .
uv run --frozen mypy src
uv run --frozen pytest
APP_ROOT_PATH='' uv run --frozen uvicorn user_service.main:create_app --factory --reload --port 8000
```

Other import packages are `menu_service`, `order_service`, `notification_service`, and
`websocket_service`. Use distinct ports for concurrent host processes. Read the per-service
README and `.env.example`; service `.env` files are not loaded automatically.

For database-backed host processes, explicitly export `APP_DATABASE_URL` using
`postgresql+asyncpg://<service-owner>:<local-password>@localhost:5432/<service-db>`.
Supply real values locally; do not paste credentials into issues, source files, or shared logs.
Application settings use the `APP_` environment prefix. Without a database URL a DB-backed shell
still starts, liveness returns 200, and readiness returns 503. Host frontend API integration is
deferred; running through Compose gives same-origin proxy routing.

### Migrations

User, Menu, Order, and Notification have explicit schema revisions. Run migrations
explicitly before using the APIs; they never execute in application startup:

```sh
docker compose run --rm --no-deps --entrypoint /app/.venv/bin/alembic user-service upgrade head
docker compose run --rm --no-deps --entrypoint /app/.venv/bin/alembic menu-service upgrade head
docker compose run --rm --no-deps --entrypoint /app/.venv/bin/alembic order-service upgrade head
docker compose run --rm --no-deps --entrypoint /app/.venv/bin/alembic notification-service upgrade head
```

For host development, set the matching `APP_DATABASE_URL` and run `uv run --frozen alembic upgrade
head` in the service directory. Later, create revisions with `uv run --frozen alembic revision
--autogenerate -m "Describe the schema change"` and review generated SQL before upgrading.
Do not migrate or connect to another service's database from application code.

## Frontend development and checks

```sh
npm ci
npm run typecheck
npm run build
npm run dev --workspace @mai/telegram-mini-app
# In another terminal:
npm run dev --workspace @mai/kitchen-app
```

Host dev ports are 3000/3001. Builds write static files to each app's ignored `out/` directory.
There is no runtime Next.js server in the containers. Do not add server actions, runtime API
handlers, or default `next/image` optimization without reconsidering static deployment. shadcn/ui
configuration and `cn` helpers are local to each app; a shared UI package is intentionally deferred.
TanStack Query providers are prepared; Zustand and the Mini App SDK are installed but unused.

## Contract checks and CI

```sh
uv sync --frozen
uv run --frozen ruff check infra tests
uv run --frozen python -m unittest discover -s tests/contracts -v
```

GitHub Actions runs independent Python service checks/builds, TypeScript/static builds, contract
validation, and a disposable Compose integration job. CI generates its own temporary credentials
and needs no Telegram token or deployment secret.
## Release containers

Stable GitHub releases publish Linux AMD64 images to [GitHub Packages](https://github.com/users/KirillBelianskiy/packages?repo_name=mai-stolovka).
Each image carries the release tag and source commit. The workflow does not deploy the application.

```sh
docker pull ghcr.io/kirillbelianskiy/mai-stolovka/telegram-mini-app:v1.0.0
docker pull ghcr.io/kirillbelianskiy/mai-stolovka/kitchen-app:v1.0.0
```

The same registry path also contains `user-service`, `menu-service`, `order-service`,
`notification-service`, `websocket-service` and `proxy`. Private packages require read access.
Use the [local stack](#run-the-local-stack) for a complete environment with databases and routing.

## Project tooling

Keep the local skills generator and its private caches outside product commits.

The separate [MAI Food project skill](https://github.com/Bobr2610/mai-food-codex-skill) is generated
from [Codex Skill Forge](https://github.com/Bobr2610/codex-skill-forge). Its local checkout is the
sibling `mai-food-codex-skill` directory, outside product source. The `kirill_bel` member cache
stays private and ignored; the generator source is preserved unchanged.

## Troubleshooting and next work

- If Docker reports that it cannot connect, start Docker Desktop/Engine and verify `docker info`.
- If a port is occupied, change its `.env` value and recreate the affected containers.
- A PostgreSQL authentication failure after changing `.env` usually means the volume still has
  the previous credentials; do not reset valuable data to fix configuration.
- For 503 readiness, inspect DB connectivity and the matching service credentials. Health responses
  deliberately omit connection details.
- Re-run `uv lock` within the owning service only when intentionally changing dependencies; use
  `npm install` at the root for deliberate frontend dependency changes and review the lockfile.

The current release preserves the approved role and order policies. The remaining operational
steps, including live Telegram and recovery acceptance, are documented in the Yandex runbook
and [pilot readiness runbook](docs/deployment/operations/readiness-runbook.md).
