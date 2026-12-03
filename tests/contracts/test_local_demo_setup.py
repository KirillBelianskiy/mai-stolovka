"""Interrupted local initialization can resume without replacing existing keys."""

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
with patch.object(sys, "path", [str(ROOT / "infra"), *sys.path]):
    spec = importlib.util.spec_from_file_location("local_demo", ROOT / "infra/local-demo.py")
    demo = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(demo)

SETTINGS = """POSTGRES_PORT=5544
KAFKA_PORT=9192
MINI_APP_PORT=8180
KITCHEN_APP_PORT=8181
TELEGRAM_BOT_TOKEN=local-demo:synthetic-test-only
"""


class LocalSetupTests(unittest.TestCase):
    def test_missing_key_pair_is_generated_once_on_resume(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env = root / ".env"
            env.write_text(SETTINGS)

            def generate(args):
                self.assertEqual(args[-1], "infra/create-auth-env.py")
                env.write_text(
                    SETTINGS + "JWT_PRIVATE_KEY_BASE64=test\nJWT_PUBLIC_KEY_BASE64=test\n"
                )

            with (
                patch.object(demo, "ROOT", root),
                patch.object(demo, "ACCESS", root / "private/access.json"),
                patch.object(demo, "run", side_effect=generate) as run,
            ):
                demo.init()
                demo.init()
                run.assert_called_once()

    def test_partial_pair_is_preserved_and_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            content = SETTINGS + "JWT_PRIVATE_KEY_BASE64=existing-test-value\n"
            (root / ".env").write_text(content)
            with patch.object(demo, "ROOT", root), patch.object(demo, "run") as run:
                with self.assertRaisesRegex(SystemExit, "incomplete"):
                    demo.init()
                run.assert_not_called()
            self.assertEqual((root / ".env").read_text(), content)


class LocalWalletSeedTests(unittest.TestCase):
    def test_demo_launch_account_seeds_once_and_fixture_orders_use_a_separate_wallet(self):
        import json
        from datetime import UTC, datetime, timedelta
        from urllib.parse import parse_qs
        from uuid import NAMESPACE_URL, uuid5

        tokens = {}
        credits = {}
        balances = {"previous-demo-account": 70000}
        orders = []
        templates = []
        demo_user_id = f"user-{demo.DEMO_CUSTOMER['id']}"

        def request(method, path, body=None, token=None, key=None):
            if path.endswith("/auth/staff"):
                return {"access_token": "administrator"}
            if path.endswith("/auth/telegram"):
                payload = json.loads(parse_qs(body["init_data"])["user"][0])
                user_id = f"user-{payload['id']}"
                tokens[user_id] = payload["username"]
                return {"access_token": user_id, "user": {"id": user_id}}
            if path.endswith("/wallet/credits"):
                self.assertEqual(token, "administrator")
                if key not in credits:
                    credits[key] = body.copy()
                    balances[body["user_id"]] = balances.get(body["user_id"], 0) + body["amount"]
                return {}
            if path.endswith("/wallet"):
                return {"balance": balances[token]}
            if path.endswith("/schedule/templates"):
                if method == "POST":
                    templates.append(body)
                return templates.copy()
            if path.startswith("/api/v1/orders/availability?"):
                start = (datetime.now(UTC) + timedelta(days=1)).replace(second=0, microsecond=0)
                return {"selection": {"start_time": start.isoformat()}, "alternatives": []}
            if path == "/api/v1/orders/":
                if method == "GET":
                    return {"total": sum(order["user"] == token for order in orders)}
                self.assertEqual(body["fulfillment_type"], "TAKEAWAY")
                self.assertNotIn("slot_id", body)
                balances[token] -= body["expected_total_amount"]
                order = {"id": str(len(orders)), "version": 1, "user": token}
                orders.append(order)
                return order
            if path.endswith("/status"):
                return {"id": path.split("/")[-2], "version": body["expected_version"] + 1}
            self.fail(f"Unexpected path {method} {path}")

        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            access = state / "access.json"
            access.write_text(json.dumps({"password": "synthetic fixture only"}))
            items = [{"id": f"dish-{index}", "price": 10000} for index in range(3)]
            with (
                patch.object(demo, "STATE", state),
                patch.object(demo, "ACCESS", access),
                patch.object(demo, "run"),
                patch.object(demo, "seed_menu", return_value=items),
                patch.object(demo, "env", return_value={"TELEGRAM_BOT_TOKEN": "local-demo:test"}),
                patch.object(demo, "request", side_effect=request),
            ):
                demo.seed()
                demo.login()
                url = (state / "client-url.txt").read_text().strip()
                launch_data = parse_qs(url.split("#", 1)[1])["tgWebAppData"][0]
                launched = request(
                    "POST", "/api/v1/users/auth/telegram", {"init_data": launch_data}
                )
                self.assertEqual(launched["user"]["id"], demo_user_id)
                self.assertEqual(
                    request("GET", "/api/v1/orders/wallet", token=launched["access_token"]),
                    {"balance": 200000},
                )
                self.assertEqual(json.loads(access.read_text())["client_id"], demo_user_id)
                balances[demo_user_id] = 0  # Simulate spending all the initial credit.
                templates[0]["enabled"] = False
                demo.seed()

        key = str(uuid5(NAMESPACE_URL, f"mai-food-local-demo:initial-wallet:{demo_user_id}"))
        self.assertEqual(credits[key], {"user_id": demo_user_id, "amount": 200000})
        self.assertEqual(sum(credit["user_id"] == demo_user_id for credit in credits.values()), 1)
        self.assertEqual(balances[demo_user_id], 0)
        self.assertEqual(balances["previous-demo-account"], 70000)
        self.assertEqual(len(orders), 3)
        self.assertEqual(len({order["user"] for order in orders}), 1)
        self.assertNotEqual(orders[0]["user"], demo_user_id)
        self.assertEqual(len(templates), 1)
        self.assertFalse(templates[0]["enabled"])


if __name__ == "__main__":
    unittest.main()
