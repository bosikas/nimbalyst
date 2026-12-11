import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';

// Keep Vibe's normal ACP entry point and extend its session setup and steering.
// The Python source is bundled with the same runtime that launches the child.
const steeringBridge = `
import inspect
import sys
from vibe.acp.entrypoint import main

if sys.argv[1:] == ["--nimbalyst-skip-default-instructions"]:
    sys.argv.pop()
    from vibe.app_server import _runtime
    original_agents_md_section = getattr(_runtime, "get_agents_md_section", None)
    if not callable(original_agents_md_section):
        raise RuntimeError("This Mistral Vibe version cannot skip default instruction files.")

    def without_default_instruction_files(user_doc, project_docs, *, project_instructions=None):
        return original_agents_md_section("", [], project_instructions=project_instructions)

    _runtime.get_agents_md_section = without_default_instruction_files

try:
    from vibe.acp import agent
    from vibe.app_server import _runtime
    from vibe.app_server._unified_harness_backend_adapter import UnifiedHarnessBackendAdapter
    build_system_instructions = _runtime._build_unified_system_instructions
    restore_session_state = UnifiedHarnessBackendAdapter.restore_session_state
    start_turn = UnifiedHarnessBackendAdapter.start_turn
    native_guidance = (
        "extra" in inspect.signature(build_system_instructions).parameters
        and callable(restore_session_state)
    )
except (ImportError, AttributeError, TypeError, ValueError):
    native_guidance = False

startup_instructions = None
if native_guidance:
    def with_startup_instructions(*args, extra=None, **kwargs):
        if startup_instructions:
            extra = "\\n\\n".join(part for part in (extra, startup_instructions) if part)
        return build_system_instructions(*args, extra=extra, **kwargs)

    async def refresh_startup_instructions(self):
        if self._session.active_turn_id is None:
            await self._session.reconfigure_system_instructions(
                self._running.core_config.system_instructions
            )
            self._nimbalyst_startup_instructions_pending = False

    async def restore_with_startup_instructions(self):
        # Vibe can already be recovering an interrupted turn. Keep that
        # turn's checkpoint prompt and refresh at the next idle boundary.
        if startup_instructions is not None and not self._session.ephemeral:
            self._nimbalyst_startup_instructions_pending = True
            await refresh_startup_instructions(self)
        await restore_session_state(self)

    async def start_turn_with_startup_instructions(self, *args, **kwargs):
        if getattr(self, "_nimbalyst_startup_instructions_pending", False):
            await self._await_turn_settled()
            await refresh_startup_instructions(self)
        return await start_turn(self, *args, **kwargs)

    _runtime._build_unified_system_instructions = with_startup_instructions
    UnifiedHarnessBackendAdapter.restore_session_state = restore_with_startup_instructions
    UnifiedHarnessBackendAdapter.start_turn = start_turn_with_startup_instructions

try:
    from pydantic import TypeAdapter
    from vibe.acp import agent
    from vibe.acp.content import AcpContentBlock
    from vibe.app_server import protocol
    from vibe.app_server.session import AppServerSession
    compatible = (
        hasattr(agent.VibeAcpAgent, "_prepare_turn_input")
        and hasattr(AppServerSession, "active_turn_id")
        and "require_active_turn" in inspect.signature(
            AppServerSession.inject_user_context
        ).parameters
    )
    if compatible:
        prompt_adapter = TypeAdapter(list[AcpContentBlock])
except (ImportError, AttributeError, TypeError, ValueError):
    compatible = False

# Vibe's ACP model and thinking pick also becomes the user's global default
# (~/.vibe/config.toml), as its own picker's does. Nimbalyst sets both on every
# turn per session, so keep each pick on the session it was made for.
try:
    from vibe.app_server import _runtime_resources
    model_pick = _runtime_resources.ModelConfigWriteParams
    if "session_only" in model_pick.model_fields:
        _runtime_resources.ModelConfigWriteParams = (
            lambda **fields: model_pick(**{"session_only": True, **fields})
        )
except (ImportError, AttributeError):
    pass

def only_waiting(app_server, turn_id):
    effects = [
        entry for entry in getattr(app_server, "history", ())
        if entry.turn_id == turn_id and entry.type == "effect"
        and entry.state.status in ("pending", "running", "blocked")
    ]
    return bool(effects) and all(
        entry.state.status == "running" and entry.detail.tool_name == "self.wait"
        for entry in effects
    )

if native_guidance or compatible:
    class NimbalystAgent(agent.VibeAcpAgent):
        async def ext_method(self, method, params):
            if method == "nimbalyst/startup_instructions" and native_guidance:
                global startup_instructions
                instructions = params.get("instructions")
                if self.sessions or not isinstance(instructions, str):
                    return {"accepted": False}
                startup_instructions = instructions
                return {"accepted": True}

            if method not in ("nimbalyst/steer", "nimbalyst/steer_wait") or not compatible:
                return await super().ext_method(method, params)

            session = self.sessions.get(params["sessionId"])
            if session is None or not session.app_server.active_turn_id:
                return {"accepted": False}
            turn_id = session.app_server.active_turn_id
            waiting_only = method == "nimbalyst/steer_wait"
            if waiting_only and not only_waiting(session.app_server, turn_id):
                return {"accepted": False}
            content = agent.project_prompt(prompt_adapter.validate_python(params["prompt"]))
            turn_input = await self._prepare_turn_input(
                session, content, message_id=params["messageId"], display=None
            )
            if session.app_server.active_turn_id != turn_id or (
                waiting_only and not only_waiting(session.app_server, turn_id)
            ):
                return {"accepted": False}
            try:
                await session.app_server.inject_user_context(
                    turn_input.text,
                    as_message=True,
                    inject_invoked_skill=True,
                    images=turn_input.images,
                    resources=turn_input.resources,
                    client_message_id=turn_input.client_message_id,
                    mention_stats=turn_input.mention_stats,
                    require_active_turn=True,
                )
            except protocol.AppServerResponseError as exc:
                if exc.error.code == protocol.ProtocolErrorCode.CONFLICT:
                    return {"accepted": False}
                raise
            return {"accepted": True}

    agent.VibeAcpAgent = NimbalystAgent

main()
`;

export function resolveVibeSteeringLaunch(command: string, args: string[], skipDefaultInstructions = false) {
  const launch = resolvePythonLauncher(command, args);
  if (!skipDefaultInstructions) return launch ?? { command, args };
  if (!launch) throw new Error('Skipping default instruction files requires a compatible Python installation of Mistral Vibe.');
  return { command: launch.command, args: [...launch.args, '--nimbalyst-skip-default-instructions'] };
}

function resolvePythonLauncher(command: string, args: string[]) {
  if (!isAbsolute(command) || args.length > 0) return undefined;

  try {
    const fd = openSync(command, constants.O_RDONLY | constants.O_NONBLOCK);
    let prefix: string;
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      const bytes = Buffer.alloc(1024);
      prefix = bytes.toString('utf8', 0, readSync(fd, bytes));
    } finally {
      closeSync(fd);
    }

    const interpreter = /^#!([^\r\n]+)\r?\n/.exec(prefix)?.[1];
    if (!interpreter || !isAbsolute(interpreter) || !/^python(?:\d+(?:\.\d+)*)?$/.test(basename(interpreter))) return undefined;
    if (!prefix.includes('\nfrom vibe.acp.entrypoint import main\n')) return undefined;
    return { command: interpreter, args: ['-c', steeringBridge] };
  } catch {
    return undefined;
  }
}
