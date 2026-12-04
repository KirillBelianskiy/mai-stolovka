"""Forward only Telegram HTTPS from a private Docker bridge to a local SSH tunnel."""

import argparse
import asyncio
import ipaddress
from contextlib import suppress

TELEGRAM_CONNECT = {
    b"CONNECT api.telegram.org:443 HTTP/1.0",
    b"CONNECT api.telegram.org:443 HTTP/1.1",
}
PRIVATE_NETWORKS = tuple(
    ipaddress.IPv4Network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)
FORBIDDEN = b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"


def bridge_network(bind: str, cidr: str) -> ipaddress.IPv4Network:
    gateway = ipaddress.IPv4Address(bind)
    network = ipaddress.IPv4Network(cidr)
    if gateway not in network or not any(
        network.subnet_of(private) for private in PRIVATE_NETWORKS
    ):
        raise ValueError("Bind to the gateway of an RFC 1918 Docker bridge")
    return network


async def copy(source, destination):
    while data := await source.read(65536):
        destination.write(data)
        await destination.drain()


async def open_relay(bind: str, cidr: str, port: int, tunnel_port: int) -> asyncio.Server:
    network = bridge_network(bind, cidr)
    slots = asyncio.Semaphore(16)

    async def handle(client, response):
        upstream = None
        tasks = set()
        try:
            peer = response.get_extra_info("peername")
            if not peer or ipaddress.IPv4Address(peer[0]) not in network or slots.locked():
                return
            async with slots, asyncio.timeout(35):
                header = await asyncio.wait_for(client.readuntil(b"\r\n\r\n"), 3)
                if header.split(b"\r\n", 1)[0] not in TELEGRAM_CONNECT:
                    response.write(FORBIDDEN)
                    await response.drain()
                    return
                telegram, upstream = await asyncio.wait_for(
                    asyncio.open_connection("127.0.0.1", tunnel_port),
                    3,
                )
                response.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await response.drain()
                tasks = {
                    asyncio.create_task(copy(client, upstream)),
                    asyncio.create_task(copy(telegram, response)),
                }
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        except (OSError, TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            pass
        finally:
            for task in tasks:
                task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            for writer in (upstream, response):
                if writer is not None:
                    writer.close()
                    with suppress(OSError, TimeoutError):
                        await asyncio.wait_for(writer.wait_closed(), 1)

    return await asyncio.start_server(handle, bind, port=port, limit=8192)


async def run(args: argparse.Namespace) -> None:
    async with await open_relay(args.bind, args.network, args.port, args.tunnel_port) as server:
        await server.serve_forever()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bind", required=True, help="Private Docker bridge gateway IPv4")
    parser.add_argument("--network", required=True, help="Private Docker bridge network CIDR")
    parser.add_argument("--port", type=int, default=18744)
    parser.add_argument("--tunnel-port", type=int, default=18743)
    args = parser.parse_args()
    if any(not 1 <= port <= 65535 for port in (args.port, args.tunnel_port)):
        parser.error("Ports must be in the range 1–65535")
    try:
        asyncio.run(run(args))
    except ValueError as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
