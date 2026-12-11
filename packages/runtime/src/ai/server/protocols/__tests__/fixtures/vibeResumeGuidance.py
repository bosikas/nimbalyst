"""Exercise the bundled launcher with Vibe's interrupted-session contract."""

import asyncio
import sys
from types import ModuleType, SimpleNamespace


def module(name, **members):
    stub = ModuleType(name)
    vars(stub).update(members)
    sys.modules[name] = stub
    return stub


class Agent:
    sessions = {}


class Backend:
    def __init__(self, active_turn_id):
        self.active_turn_id = active_turn_id
        self.ephemeral = False
        self._session = self
        self._running = SimpleNamespace(
            core_config=SimpleNamespace(system_instructions="new instructions")
        )
        self.instructions = "checkpoint instructions"
        self.restored = False

    async def reconfigure_system_instructions(self, instructions):
        if self.active_turn_id is not None:
            raise RuntimeError(f"A turn is already running: {self.active_turn_id}")
        self.instructions = instructions

    async def restore_session_state(self):
        self.restored = True

    async def _await_turn_settled(self):
        pass

    async def start_turn(self, message):
        if self.active_turn_id is not None:
            return "busy"
        return message, self.instructions


module("vibe")
module("vibe.acp")
agent_module = module("vibe.acp.agent", VibeAcpAgent=Agent)
module("vibe.acp.entrypoint", main=lambda: None)
module("vibe.app_server")
module(
    "vibe.app_server._runtime",
    _build_unified_system_instructions=lambda *, extra=None: extra,
)
module(
    "vibe.app_server._unified_harness_backend_adapter",
    UnifiedHarnessBackendAdapter=Backend,
)

exec(sys.stdin.read(), {})


async def check_resume():
    agent = agent_module.VibeAcpAgent()
    result = await agent.ext_method(
        "nimbalyst/startup_instructions", {"instructions": "new instructions"}
    )
    assert result == {"accepted": True}

    backend = Backend(active_turn_id="interrupted-turn")
    await backend.restore_session_state()
    assert backend.restored
    assert backend.instructions == "checkpoint instructions"
    assert await backend.start_turn("next prompt") == "busy"
    backend.active_turn_id = None
    assert await backend.start_turn("next prompt") == ("next prompt", "new instructions")

    idle_backend = Backend(active_turn_id=None)
    await idle_backend.restore_session_state()
    assert idle_backend.restored
    assert idle_backend.instructions == "new instructions"


asyncio.run(check_resume())
