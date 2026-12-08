import importlib.util
import json
from pathlib import Path
from typing import Any, Dict, List

import morphize_hermes
from morphize_hermes import (
    MorphizeContextEngine,
    MorphizeHermesConfig,
    MorphizeMemoryProvider,
    register,
    register_memory,
)
from morphize_hermes.cli import main as cli_main
from morphize_hermes.messages import is_morphize_snapshot_message


class _FakeCtx:
    def __init__(self) -> None:
        self.engines: List[Any] = []
        self.memory_providers: List[Any] = []
        self.hooks: Dict[str, Any] = {}
        self.commands: Dict[str, Any] = {}

    def register_context_engine(self, engine: Any) -> None:
        self.engines.append(engine)

    def register_memory_provider(self, provider: Any) -> None:
        self.memory_providers.append(provider)

    def register_hook(self, name: str, cb: Any) -> None:
        self.hooks[name] = cb

    def register_command(self, name: str, handler: Any, **meta: Any) -> None:
        self.commands[name] = handler


def test_hermes_discovery_markers_registration_and_cli_install(tmp_path: Path) -> None:
    init_file = Path(morphize_hermes.__file__)
    header = init_file.read_text(encoding="utf-8")[:8192]
    assert "register_context_engine" in header
    assert "ContextEngine" in header
    assert "register_memory_provider" in header
    assert "MemoryProvider" in header
    assert (init_file.parent / "plugin.yaml").exists()

    db_path = tmp_path / "reg.db"
    ctx = _FakeCtx()
    register(ctx, config=MorphizeHermesConfig(db_path=str(db_path)))
    assert len(ctx.engines) == 1
    assert len(ctx.memory_providers) == 1
    assert "pre_tool_call" in ctx.hooks
    assert "morphize" in ctx.commands
    ctx.engines[0].close()
    ctx.memory_providers[0].shutdown()

    ctx2 = _FakeCtx()
    p = register_memory(ctx2, config=MorphizeHermesConfig(db_path=str(db_path)))
    assert len(ctx2.memory_providers) == 1
    p.shutdown()

    fake_home = tmp_path / "hermes-home"
    assert cli_main(["install", "--hermes-home", str(fake_home), "--copy"]) == 0
    installed_dir = fake_home / "plugins" / "morphize"
    assert (installed_dir / "__init__.py").exists()
    assert (installed_dir / "plugin.yaml").exists()
    assert cli_main(["uninstall", "--hermes-home", str(fake_home)]) == 0
    assert not installed_dir.exists()


def test_context_engine_lifecycle_select_context_tx_recall_and_clone(
    tmp_path: Path,
) -> None:
    home = tmp_path / "profile-a"
    engine = MorphizeContextEngine(MorphizeHermesConfig(inbox_limit=40))
    engine.on_session_start("hermes-s1", hermes_home=str(home))

    try:
        engine.update_model("claude-sonnet", 64000)
        assert engine.get_status()["context_length"] == 64000

        req_msgs = [
            {"role": "system", "content": "You are a helpful coding assistant."},
            {
                "id": "m1",
                "role": "user",
                "content": "Project Apollo requires 权限控制 and instant rollback.",
            },
            {
                "id": "m2",
                "role": "assistant",
                "content": "Understood, enabling RBAC + rollback.",
            },
        ]
        current_user = {"id": "m3", "role": "user", "content": "Inspect auth middleware."}
        req_msgs_snapshot_safe = list(req_msgs)

        # Previous snapshot in messages must never be re-ingested
        poisoned_history = [
            {
                "role": "user",
                "content": "<!-- morphize-context-snapshot -->\n(morphize-context (stale-leak))",
            },
            *req_msgs,
            current_user,
        ]
        selected = engine.select_context(
            req_msgs + [current_user],
            conversation_messages=poisoned_history,
            budget_tokens=32000,
        )
        assert selected is not None
        assert len(req_msgs_snapshot_safe) == 3  # caller list not mutated
        assert selected[0]["role"] == "system"
        assert "(morphize-protocol" in selected[0]["content"]
        assert "hermes-host-binding" in selected[0]["content"]
        assert is_morphize_snapshot_message(selected[1])
        assert "current-turn-below" in selected[1]["content"]
        assert "stale-leak" not in selected[1]["content"]
        assert selected[2]["id"] == "m3"

        # Distill into protected Mind frame and retire older observations
        schemas = engine.get_tool_schemas()
        assert {s["name"] for s in schemas} == {"context_tx", "recall"}

        tx_out = json.loads(
            engine.handle_tool_call(
                "context_tx",
                {
                    "tx": (
                        '(context-tx (base-version 0) (reason "distill apollo") '
                        '(derive f1 (from @e1 @e2) (fact "Apollo requires RBAC + rollback")) '
                        "(protect f1) (retire @e1 @e2))"
                    )
                },
            )
        )
        assert tx_out["new_version"] == 1

        # Next select_context reflects distilled Mind frame without duplicated protocol
        selected2 = engine.select_context(selected, conversation_messages=poisoned_history)
        assert selected2 is not None
        assert selected2[0]["content"].count("(morphize-protocol") == 1
        assert "Apollo requires RBAC" in selected2[1]["content"]

        # FTS5 recall hits retired CJK + English content
        recall_out = json.loads(
            engine.handle_tool_call("recall", {"mode": "search", "query": "权限控制"})
        )
        assert len(recall_out["hits"]) == 1
        assert recall_out["hits"][0]["retired"] is True

        # clone_for_agent creates independent mutable state sharing backend
        child = engine.clone_for_agent()
        child.update_model("small-model", 16000)
        assert child.context_length == 16000
        assert engine.context_length != 16000
        child.close()

        # Slash commands
        assert "1 active (1 protected)" in engine.handle_command("status")
        assert "f1 [protected]" in engine.handle_command("inspect")
        assert "64,000" in engine.handle_command("64k")
        assert "obs-1" in engine.handle_command("recall Apollo")
        assert "reset to auto" in engine.handle_command("auto")

        engine.on_turn_complete(poisoned_history, usage={"prompt_tokens": 500, "completion_tokens": 80})
        assert engine.last_completion_tokens == 80
        engine.on_session_end("hermes-s1", poisoned_history)
    finally:
        engine.close()


def test_context_engine_critical_gate_fuse_cap_and_compress(tmp_path: Path) -> None:
    db_path = tmp_path / "gate.db"
    engine = MorphizeContextEngine(
        MorphizeHermesConfig(
            db_path=str(db_path),
            token_budget=2400,
            soft_token_limit=1400,
            maintenance_reserve_tokens=500,
            max_maintenance_tx_per_turn=2,
        )
    )
    engine.on_session_start("gate-s1")

    try:
        heavy = [
            {
                "id": f"h-{i}",
                "role": "user" if i % 2 == 1 else "assistant",
                "content": f"Audit log row {i}: " + "Detailed verification output. ".repeat(8)
                if hasattr(str, "repeat")
                else f"Audit log row {i}: " + ("Detailed verification output. " * 8),
            }
            for i in range(1, 25)
        ]
        heavy.append({"id": "h-cur", "role": "user", "content": "Proceed next."})

        selected = engine.select_context(heavy)
        assert selected is not None
        assert engine.should_compress() is True
        should, reason = engine.should_compress_info()
        assert should is True and reason is not None

        # pre_tool_call blocks physical tools, allows context_tx and recall
        blocked = engine.check_pre_tool_call("terminal", {"cmd": "ls"})
        assert blocked is not None
        assert blocked["action"] == "block"
        assert "TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE" in blocked["message"]
        assert engine.check_pre_tool_call("context_tx", {}) is None
        assert engine.check_pre_tool_call("recall", {}) is None

        # Distilling and retiring heavy entries clears gate immediately
        retire_refs = " ".join(f"@e{i}" for i in range(1, 25))
        engine.handle_tool_call(
            "context_tx",
            {
                "tx": (
                    f'(context-tx (base-version 0) (reason "free space") '
                    f'(derive f1 (from @e1 @e2) (fact "Logs 1-24 audited")) (retire {retire_refs}))'
                )
            },
        )
        assert engine.check_pre_tool_call("terminal", {}) is None

        # compress(force=True) re-arms maintenance cleanly
        compressed = engine.compress(heavy, force=True)
        assert is_morphize_snapshot_message(compressed[1])
        assert engine.check_pre_tool_call("read_file", {}) is not None

        # Overflow again to test max_maintenance_tx_per_turn=2 fuse cap while still critical
        overflow = [
            {
                "id": f"ov-{i}",
                "role": "user" if i % 2 == 1 else "assistant",
                "content": f"Overflow trace {i}: " + ("Detailed verification payload. " * 8),
            }
            for i in range(1, 31)
        ]
        overflow.append({"id": "ov-cur", "role": "user", "content": "Check fuse."})
        engine.select_context(overflow)
        assert engine.check_pre_tool_call("read_file", {}) is not None

        engine.handle_tool_call(
            "context_tx",
            {
                "tx": '(context-tx (base-version 1) (reason "fuse 1") (derive f2 (from @e26) (fact "F2")) (retire @e26))'
            },
        )
        assert engine.check_pre_tool_call("read_file", {}) is not None

        engine.handle_tool_call(
            "context_tx",
            {
                "tx": '(context-tx (base-version 2) (reason "fuse 2") (derive f3 (from @e27) (fact "F3")) (retire @e27))'
            },
        )
        assert engine.check_pre_tool_call("read_file", {}) is None
    finally:
        engine.close()


def test_memory_provider_lifecycle_prefetch_and_profile_isolation(
    tmp_path: Path,
) -> None:
    home_a = tmp_path / "home-alpha"
    home_b = tmp_path / "home-beta"

    prov_a = MorphizeMemoryProvider()
    prov_b = MorphizeMemoryProvider()
    assert prov_a.name == "morphize"
    assert prov_a.is_available() is True

    prov_a.initialize("mem-s1", hermes_home=str(home_a), agent_context="primary")
    prov_b.initialize("mem-s1", hermes_home=str(home_b), agent_context="primary")

    try:
        assert "FTS5" in prov_a.system_prompt_block()
        assert {s["name"] for s in prov_a.get_tool_schemas()} == {"recall"}

        prov_a.sync_turn(
            "Apollo requires 数据库加密 and audit logs.",
            "Configured AES-256 encryption for Apollo.",
        )

        # Trivial greetings skip prefetch and clear recall_status
        assert prov_a.prefetch("thanks!") == ""
        assert prov_a.recall_status() is None

        # Meaningful query retrieves CJK match and updates RecallStatus
        recalled = prov_a.prefetch("数据库加密")
        assert "AES-256" in recalled or "数据库加密" in recalled
        status = prov_a.recall_status()
        assert status is not None
        assert status.provider_label == "Morphize"
        assert status.count >= 1

        # Isolated profile B has no cross-leakage from profile A
        assert prov_b.prefetch("数据库加密") == ""
        assert (home_a / "morphize.db").exists()
        assert (home_b / "morphize.db").exists()

        # Queued prefetch fallback
        prov_a.queue_prefetch("audit logs")
        assert "Apollo" in prov_a.prefetch("")

        # Tool dispatch returns JSON
        tool_json = json.loads(
            prov_a.handle_tool_call("recall", {"mode": "search", "query": "AES-256"})
        )
        assert len(tool_json["hits"]) >= 1

        # Subagent context stays read-only on sync_turn
        prov_sub = MorphizeMemoryProvider()
        prov_sub.initialize("mem-s2", hermes_home=str(home_a), agent_context="subagent")
        prov_sub.sync_turn("Should not write secret-xyz", "Ignored")
        assert prov_a.prefetch("secret-xyz", session_id="mem-s2") == ""
        prov_sub.shutdown()
    finally:
        prov_a.shutdown()
        prov_b.shutdown()
