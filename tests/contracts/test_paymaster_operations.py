import asyncio
import importlib.util
import ipaddress
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

ROOT = Path(__file__).resolve().parents[2]
ENDPOINT = "https://app.example.org/api/v1/users/internal/v1/telegram/webhook"
UPDATES = ["message", "pre_checkout_query"]


def load_tool(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "infra/production" / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


relay = load_tool("paymaster_telegram_relay")
webhook = load_tool("configure_paymaster_webhook")


class RelayTests(unittest.IsolatedAsyncioTestCase):
    def test_bind_is_restricted_to_a_private_bridge(self):
        self.assertEqual(
            relay.bridge_network("172.18.0.1", "172.18.0.0/16"),
            ipaddress.IPv4Network("172.18.0.0/16"),
        )
        for bind, cidr in [
            ("0.0.0.0", "0.0.0.0/0"),
            ("8.8.8.8", "8.8.8.0/24"),
            ("172.18.0.1", "10.0.0.0/8"),
        ]:
            with self.subTest(bind=bind), self.assertRaises(ValueError):
                relay.bridge_network(bind, cidr)

    async def test_relay_rejects_other_targets_and_only_forwards_telegram_tunnel(self):
        upstream = AsyncMock()

        async def fake_ssh_tunnel(reader, writer):
            payload = await reader.readexactly(4)
            await upstream(payload)
            writer.write(b"pong")
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        async with await asyncio.start_server(fake_ssh_tunnel, "127.0.0.1", 0) as tunnel:
            port = tunnel.sockets[0].getsockname()[1]
            with patch.object(relay, "PRIVATE_NETWORKS", (ipaddress.IPv4Network("127.0.0.0/8"),)):
                server = await relay.open_relay("127.0.0.1", "127.0.0.0/8", 0, port)

            async with server:
                relay_port = server.sockets[0].getsockname()[1]
                async with asyncio.timeout(4):
                    for header in (
                        b"CONNECT example.org:443 HTTP/1.1",
                        b"CONNECT api.telegram.org:80 HTTP/1.1",
                        b"GET https://api.telegram.org/ HTTP/1.1",
                    ):
                        reader, writer = await asyncio.open_connection("127.0.0.1", relay_port)
                        writer.write(header + b"\r\n\r\n")
                        await writer.drain()
                        self.assertIn(b"403 Forbidden", await reader.readuntil(b"\r\n\r\n"))
                        writer.close()
                        await writer.wait_closed()
                    upstream.assert_not_awaited()

                    reader, writer = await asyncio.open_connection("127.0.0.1", relay_port)
                    writer.write(b"CONNECT api.telegram.org:443 HTTP/1.1\r\n\r\nping")
                    await writer.drain()
                    self.assertIn(
                        b"200 Connection Established", await reader.readuntil(b"\r\n\r\n")
                    )
                    self.assertEqual(await reader.readexactly(4), b"pong")
                    upstream.assert_awaited_once_with(b"ping")
                    writer.close()
                    await writer.wait_closed()


class WebhookTests(unittest.TestCase):
    def test_registration_preserves_updates_and_existing_queue(self):
        call = Mock(
            side_effect=[
                {"url": ENDPOINT, "allowed_updates": ["callback_query"]},
                True,
                {"url": ENDPOINT, "allowed_updates": ["callback_query", *UPDATES]},
            ]
        )
        preflight = Mock()
        webhook.configure(call, ENDPOINT, "synthetic", register=True, preflight=preflight)
        preflight.assert_called_once_with(ENDPOINT, "synthetic")
        self.assertEqual(
            call.call_args_list[1].args,
            (
                "setWebhook",
                {
                    "url": ENDPOINT,
                    "secret_token": "synthetic",
                    "drop_pending_updates": False,
                    "allowed_updates": ["callback_query", *UPDATES],
                },
            ),
        )

    def test_existing_foreign_endpoint_is_not_replaced(self):
        call = Mock(return_value={"url": "https://other.example.org/webhook"})
        preflight = Mock()
        with self.assertRaisesRegex(ValueError, "different webhook"):
            webhook.configure(call, ENDPOINT, "synthetic", register=True, preflight=preflight)
        call.assert_called_once_with("getWebhookInfo", {})
        preflight.assert_not_called()

    def test_readonly_check_never_writes_and_requires_payment_updates(self):
        call = Mock(return_value={"url": ENDPOINT, "allowed_updates": ["message"]})
        with self.assertRaisesRegex(ValueError, "both payment update types"):
            webhook.configure(call, ENDPOINT, "synthetic", register=False, preflight=Mock())
        call.assert_called_once_with("getWebhookInfo", {})

    def test_exact_https_endpoint(self):
        webhook.validate_endpoint(ENDPOINT)
        for endpoint in (
            ENDPOINT.replace("https:", "http:", 1),
            ENDPOINT + "?probe=1",
            ENDPOINT.replace("app.example.org", "user@app.example.org", 1),
            ENDPOINT + "/",
        ):
            with self.subTest(endpoint=endpoint), self.assertRaises(ValueError):
                webhook.validate_endpoint(endpoint)
