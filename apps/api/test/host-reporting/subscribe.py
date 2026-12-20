"""Create the webhook with Hermes' native signing and route storage."""
import asyncio
import os
import sys

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from tools.mcp.events import _route_name, _subscribe_event


async def main():
    headers = {"Authorization": "Bearer " + os.environ["DATUM_MCP_API_KEY"]}
    async with httpx2.AsyncClient(headers=headers) as client:
        async with streamable_http_client(sys.argv[1], http_client=client) as streams:
            async with ClientSession(streams[0], streams[1]) as session:
                await session.initialize()
                await _subscribe_event(session, {
                    "name": "member.created", "arguments": {},
                    "instructions": "Draft a welcome. Do not send anything."
                }, "datum")
                print(_route_name("datum", "member.created", {}))


asyncio.run(main())
