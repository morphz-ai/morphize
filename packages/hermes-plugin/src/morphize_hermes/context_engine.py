"""Morphize ContextEngine implementation for Nous Research Hermes Agent."""

from __future__ import annotations

import os
import threading
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from morphize import MorphizeEngine

from ._compat import ContextEngineBase
from .config import (
    DEFAULT_TOKEN_BUDGET,
    MorphizeHermesConfig,
    compute_budget_options,
    parse_memory_limit_spec,
    resolve_config,
    resolve_db_path,
)
from .messages import (
    MORPHIZE_PROTOCOL_MARKER,
    create_snapshot_message,
    extract_current_turn_tail,
    normalize_openai_messages,
)
from .tools import build_tool_schemas, dispatch_tool_call

_ALLOWED_DURING_GATE = frozenset({"context_tx", "recall"})
_DEFAULT_SESSION_ID = "hermes-default"


class _CriticalGateState:
    __slots__ = ("active", "turn", "maintenance_tx_used", "fuse_exhausted")

    def __init__(
        self,
        *,
        active: bool,
        turn: int,
        maintenance_tx_used: int = 0,
        fuse_exhausted: bool = False,
    ) -> None:
        self.active = active
        self.turn = turn
        self.maintenance_tx_used = maintenance_tx_used
        self.fuse_exhausted = fuse_exhausted


class MorphizeContextEngine(ContextEngineBase):
    """Transactional S-Expression ContextEngine backed by Morphize."""

    def __init__(
        self,
        config: Optional[MorphizeHermesConfig] = None,
        *,
        shared_engine: Optional[MorphizeEngine] = None,
        bound_db_path: Optional[str] = None,
    ) -> None:
        self._config = config or resolve_config()
        self._lock = threading.RLock()
        self._engine: Optional[MorphizeEngine] = shared_engine
        self._owns_engine = shared_engine is None
        self._db_path: Optional[str] = bound_db_path
        self._hermes_home: Optional[str] = None

        self._session_id: str = _DEFAULT_SESSION_ID
        self._session_turns: Dict[str, int] = {}
        self._gates: Dict[str, _CriticalGateState] = {}
        self._last_pressure: Dict[str, Dict[str, Any]] = {}

        self.last_prompt_tokens = 0
        self.last_completion_tokens = 0
        self.last_total_tokens = 0
        self.context_length = self._config.token_budget or DEFAULT_TOKEN_BUDGET
        self.threshold_percent = 0.75
        self.threshold_tokens = int(self.context_length * self.threshold_percent)
        self.compression_count = 0
        self.protect_first_n = 3
        self.protect_last_n = 6
        self.emit_automatic_compaction_status = True

    @property
    def name(self) -> str:
        return "morphize"

    def _ensure_engine(self) -> MorphizeEngine:
        with self._lock:
            if self._engine is not None:
                return self._engine
            db_path = self._db_path or resolve_db_path(
                self._config.db_path, self._hermes_home
            )
            Path(db_path).parent.mkdir(parents=True, exist_ok=True)
            self._db_path = db_path
            self._engine = MorphizeEngine.open(db_path)
            self._owns_engine = True
            return self._engine

    def clone_for_agent(self) -> "MorphizeContextEngine":
        engine = self._ensure_engine()
        cloned = MorphizeContextEngine(
            self._config,
            shared_engine=engine,
            bound_db_path=self._db_path,
        )
        cloned._hermes_home = self._hermes_home
        cloned.context_length = self.context_length
        cloned.threshold_percent = self.threshold_percent
        cloned.threshold_tokens = self.threshold_tokens
        return cloned

    def on_session_start(self, session_id: str, **kwargs: Any) -> None:
        with self._lock:
            sid = (session_id or "").strip() or _DEFAULT_SESSION_ID
            self._session_id = sid
            hermes_home = kwargs.get("hermes_home")
            if isinstance(hermes_home, str) and hermes_home.strip():
                self._hermes_home = hermes_home.strip()
                if self._engine is None:
                    self._db_path = resolve_db_path(
                        self._config.db_path, self._hermes_home
                    )
            engine = self._ensure_engine()
            engine.ensure_context(sid)

    def update_model(
        self,
        model: str,
        context_length: int,
        base_url: str = "",
        api_key: str = "",
        provider: str = "",
        api_mode: str = "",
    ) -> None:
        with self._lock:
            if context_length > 0:
                self.context_length = context_length
                self.threshold_tokens = int(context_length * self.threshold_percent)

    def update_from_response(self, usage: Dict[str, Any]) -> None:
        with self._lock:
            if not isinstance(usage, dict):
                return
            prompt = usage.get("prompt_tokens", usage.get("input_tokens"))
            completion = usage.get("completion_tokens", usage.get("output_tokens"))
            total = usage.get("total_tokens")
            if isinstance(prompt, int):
                self.last_prompt_tokens = prompt
            if isinstance(completion, int):
                self.last_completion_tokens = completion
            if isinstance(total, int):
                self.last_total_tokens = total
            elif isinstance(prompt, int) and isinstance(completion, int):
                self.last_total_tokens = prompt + completion

    def _update_gate_from_pressure(
        self, session_id: str, turn: int, pressure: Dict[str, Any]
    ) -> Optional[_CriticalGateState]:
        self._last_pressure[session_id] = pressure
        level = pressure.get("level")
        if level == "critical":
            prev = self._gates.get(session_id)
            used = prev.maintenance_tx_used if (prev and prev.turn == turn) else 0
            exhausted = used >= self._config.max_maintenance_tx_per_turn
            state = _CriticalGateState(
                active=not exhausted,
                turn=turn,
                maintenance_tx_used=used,
                fuse_exhausted=exhausted,
            )
            self._gates[session_id] = state
            return state
        self._gates.pop(session_id, None)
        return None

    def _resolve_budget_options(
        self,
        engine: MorphizeEngine,
        session_id: str,
        turn: int,
        budget_tokens: int = 0,
        pointer_ids: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        host_budget = budget_tokens if budget_tokens > 0 else self.context_length
        session_hard = engine.get_hard_token_limit(session_id)
        return compute_budget_options(
            config=self._config,
            turn=turn,
            host_token_budget=host_budget,
            session_hard_limit=session_hard,
            current_turn_pointer_ids=pointer_ids,
        )

    def _build_host_protocol(
        self, engine: MorphizeEngine, session_id: str, pressure: Dict[str, Any]
    ) -> str:
        clauses = [
            {
                "name": "hermes-host-binding",
                "body": (
                    '(rule "Current-turn raw messages appear directly below the Morphize snapshot. '
                    'Treat older turns as managed inside (mind ...) and (inbox ...) and call `recall` to retrieve archived details.")'
                ),
            }
        ]
        if pressure.get("level") == "critical":
            clauses.append(
                {
                    "name": "hermes-critical-gate",
                    "body": (
                        '(warning "CRITICAL pressure active: non-maintenance physical tools are temporarily gated until `context_tx` releases active context tokens.")'
                    ),
                }
            )
        return engine.static_protocol(clauses)

    def _merge_system_and_protocol(
        self, request_messages: List[Dict[str, Any]], protocol_text: str
    ) -> List[Dict[str, Any]]:
        system_msgs: List[Dict[str, Any]] = []
        for msg in request_messages:
            if isinstance(msg, dict) and msg.get("role") in ("system", "developer"):
                system_msgs.append(dict(msg))

        if not system_msgs:
            return [{"role": "system", "content": protocol_text}]

        head = dict(system_msgs[0])
        content = head.get("content")
        if isinstance(content, str):
            if MORPHIZE_PROTOCOL_MARKER not in content:
                head["content"] = f"{content}\n\n{protocol_text}" if content else protocol_text
        elif isinstance(content, list):
            joined = " ".join(
                str(b.get("text", "")) for b in content if isinstance(b, dict)
            )
            if MORPHIZE_PROTOCOL_MARKER not in joined:
                head["content"] = [*content, {"type": "text", "text": f"\n\n{protocol_text}"}]
        else:
            head["content"] = protocol_text

        system_msgs[0] = head
        return system_msgs

    def select_context(
        self,
        request_messages: List[Dict[str, Any]],
        *,
        conversation_messages: Optional[List[Dict[str, Any]]] = None,
        incoming_message: Optional[Dict[str, Any]] = None,
        budget_tokens: int = 0,
    ) -> Optional[List[Dict[str, Any]]]:
        with self._lock:
            engine = self._ensure_engine()
            sid = self._session_id
            engine.ensure_context(sid)

            source_msgs: List[Dict[str, Any]] = list(
                conversation_messages if conversation_messages is not None else request_messages
            )
            if incoming_message is not None:
                in_id = incoming_message.get("id")
                already_present = bool(
                    in_id and any(isinstance(m, dict) and m.get("id") == in_id for m in source_msgs)
                )
                if not already_present:
                    source_msgs.append(incoming_message)

            tail_start, _ = extract_current_turn_tail(source_msgs)
            normalized = normalize_openai_messages(
                source_msgs, base_turn=1, current_turn_start_index=tail_start
            )

            ext_to_obs_id: Dict[str, str] = {}
            if normalized.observations:
                receipt = engine.ingest_observations(sid, normalized.observations)
                for item in receipt.get("items", []):
                    ext_id = item.get("external_id")
                    if isinstance(ext_id, str):
                        ext_to_obs_id[ext_id] = item["id"]

            turn = max(1, normalized.turn_count)
            self._session_turns[sid] = turn

            pointer_ids: List[str] = []
            for ext_id in normalized.tail_external_ids:
                obs_id = ext_to_obs_id.get(ext_id)
                if obs_id and obs_id not in pointer_ids:
                    pointer_ids.append(obs_id)

            budget_opts = self._resolve_budget_options(
                engine, sid, turn, budget_tokens, pointer_ids
            )
            projected = engine.project(sid, budget_opts)
            pressure = projected["pressure"]
            self._update_gate_from_pressure(sid, turn, pressure)

            self.last_prompt_tokens = int(projected.get("estimated_tokens", 0))
            if budget_tokens > 0:
                self.context_length = budget_tokens
            self.threshold_tokens = int(
                pressure.get("critical_limit", self.threshold_tokens)
            )

            protocol_text = self._build_host_protocol(engine, sid, pressure)
            system_msgs = self._merge_system_and_protocol(request_messages, protocol_text)
            snapshot_msg = create_snapshot_message(projected["rendered_sexpr"])

            out: List[Dict[str, Any]] = [*system_msgs, snapshot_msg]
            if self._config.include_current_turn_messages:
                out.extend(normalized.tail_messages)
            return out

    def on_turn_complete(
        self,
        messages: List[Dict[str, Any]],
        usage: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> None:
        with self._lock:
            if usage:
                self.update_from_response(usage)
            engine = self._ensure_engine()
            sid = self._session_id
            engine.ensure_context(sid)

            normalized = normalize_openai_messages(messages, base_turn=1)
            if normalized.observations:
                engine.ingest_observations(sid, normalized.observations)
            turn = max(1, normalized.turn_count)
            self._session_turns[sid] = turn

            budget_opts = self._resolve_budget_options(engine, sid, turn)
            pressure = engine.evaluate_pressure(sid, budget_opts)
            self._update_gate_from_pressure(sid, turn, pressure)

    def should_compress(self, prompt_tokens: Optional[int] = None) -> bool:
        with self._lock:
            sid = self._session_id
            pressure = self._last_pressure.get(sid)
            if pressure and pressure.get("level") == "critical":
                return True
            if prompt_tokens is not None and self.threshold_tokens > 0:
                return prompt_tokens >= self.threshold_tokens
            if pressure:
                return pressure.get("level") in ("warning", "critical")
            return False

    def should_compress_info(
        self, prompt_tokens: Optional[int] = None
    ) -> tuple[bool, Optional[str]]:
        should = self.should_compress(prompt_tokens)
        if not should:
            return False, None
        pressure = self._last_pressure.get(self._session_id) or {}
        level = pressure.get("level", "threshold")
        return True, f"morphize pressure={level}"

    def compress(
        self,
        messages: List[Dict[str, Any]],
        current_tokens: Optional[int] = None,
        focus_topic: Optional[str] = None,
        force: bool = False,
        memory_context: str = "",
    ) -> List[Dict[str, Any]]:
        with self._lock:
            engine = self._ensure_engine()
            sid = self._session_id
            engine.ensure_context(sid)

            tail_start, _ = extract_current_turn_tail(messages)
            normalized = normalize_openai_messages(
                messages, base_turn=1, current_turn_start_index=tail_start
            )
            ext_to_obs_id: Dict[str, str] = {}
            if normalized.observations:
                receipt = engine.ingest_observations(sid, normalized.observations)
                for item in receipt.get("items", []):
                    ext_id = item.get("external_id")
                    if isinstance(ext_id, str):
                        ext_to_obs_id[ext_id] = item["id"]

            turn = max(1, normalized.turn_count)
            self._session_turns[sid] = turn
            pointer_ids = [
                ext_to_obs_id[eid]
                for eid in normalized.tail_external_ids
                if eid in ext_to_obs_id
            ]
            budget_opts = self._resolve_budget_options(
                engine, sid, turn, 0, pointer_ids
            )
            projected = engine.project(sid, budget_opts)
            pressure = projected["pressure"]
            self.compression_count += 1

            if force or pressure.get("level") == "critical":
                self._gates[sid] = _CriticalGateState(
                    active=True,
                    turn=turn,
                    maintenance_tx_used=0,
                    fuse_exhausted=False,
                )
            else:
                self._update_gate_from_pressure(sid, turn, pressure)

            self.last_prompt_tokens = int(projected.get("estimated_tokens", 0))
            protocol_text = self._build_host_protocol(engine, sid, pressure)
            system_msgs = self._merge_system_and_protocol(messages, protocol_text)
            snapshot_msg = create_snapshot_message(projected["rendered_sexpr"])
            out: List[Dict[str, Any]] = [*system_msgs, snapshot_msg]
            if self._config.include_current_turn_messages:
                out.extend(normalized.tail_messages)
            return out

    def get_tool_schemas(self) -> List[Dict[str, Any]]:
        return build_tool_schemas(include_context_tx=True, include_recall=True)

    def handle_tool_call(
        self, name: str, args: Dict[str, Any], **kwargs: Any
    ) -> str:
        with self._lock:
            engine = self._ensure_engine()
            sid = str(kwargs.get("session_id") or "").strip() or self._session_id

            def _after_tx(_receipt: Dict[str, Any]) -> None:
                turn = self._session_turns.get(sid, 1)
                gate = self._gates.get(sid)
                if gate and gate.active:
                    gate.maintenance_tx_used += 1
                budget_opts = self._resolve_budget_options(engine, sid, turn)
                pressure = engine.evaluate_pressure(sid, budget_opts)
                self._update_gate_from_pressure(sid, turn, pressure)
                self.last_prompt_tokens = int(pressure.get("estimated_tokens", 0))

            return dispatch_tool_call(
                engine,
                sid,
                name,
                args if isinstance(args, dict) else {},
                on_context_tx_committed=_after_tx,
            )

    def check_pre_tool_call(
        self, tool_name: str = "", args: Any = None, **kwargs: Any
    ) -> Optional[Dict[str, str]]:
        with self._lock:
            sid = str(kwargs.get("session_id") or "").strip() or self._session_id
            gate = self._gates.get(sid)
            if not gate or not gate.active or gate.fuse_exhausted:
                return None
            if tool_name in _ALLOWED_DURING_GATE:
                return None
            return {
                "action": "block",
                "message": (
                    f'TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE: Morphize critical context maintenance is required before calling "{tool_name}". '
                    'Call "context_tx" first to distill/retire Inbox observations into Mind and free active tokens (or "recall" if needed).'
                ),
            }

    def handle_command(
        self, args_text: str = "", *, session_id: Optional[str] = None
    ) -> str:
        with self._lock:
            engine = self._ensure_engine()
            sid = (session_id or "").strip() or self._session_id
            engine.ensure_context(sid)

            tokens = args_text.strip().split()
            sub = tokens[0].lower() if tokens else "status"

            if sub in ("help", "--help", "-h"):
                return "\n".join(
                    [
                        "Usage: /morphize [status | <limit> | auto | inspect | recall <query> | help]",
                        "Examples:",
                        "  /morphize status          Show Mind version, Inbox usage, and token pressure",
                        "  /morphize 64k             Set session hard token limit to 64,000",
                        "  /morphize auto            Reset session hard token limit to model budget",
                        "  /morphize inspect         List active and protected Mind frames",
                        "  /morphize recall RBAC     Search archived Memory via FTS5",
                    ]
                )

            if sub == "status":
                info = engine.inspect(sid)
                turn = self._session_turns.get(sid, 1)
                budget_opts = self._resolve_budget_options(engine, sid, turn)
                pressure = engine.evaluate_pressure(sid, budget_opts)
                gate = self._gates.get(sid)
                hard_override = info.get("hard_token_limit")
                mode_label = (
                    f"{hard_override:,} (override)" if hard_override is not None else "auto"
                )
                return "\n".join(
                    [
                        f"Morphize [{info['context_id']}]",
                        f"- Mind: v{info['mind_version']} | {info['active_frames']} active ({info['protected_count']} protected), {info['retired_frames']} retired",
                        f"- Inbox: {pressure['active_observations']} active ({info['retired_observations']} retired in Archive)",
                        f"- Pressure: {pressure['level']} ({pressure['estimated_tokens']:,} / {pressure['hard_limit']:,} tokens, mode: {mode_label})",
                        f"- Critical gate: {'ACTIVE (' + str(gate.maintenance_tx_used) + ' tx used)' if gate and gate.active else 'inactive'}",
                    ]
                )

            if sub == "inspect":
                info = engine.inspect(sid)
                lines = [
                    f"Morphize Mind ({info['context_id']}) — v{info['mind_version']}, hash {info['state_hash'][:12]}"
                ]
                frames = info.get("frames", [])
                if not frames:
                    lines.append("No Mind frames yet.")
                else:
                    for frame in frames:
                        flags = [
                            "protected" if frame.get("protected") else None,
                            "retired" if frame.get("retired") else None,
                            "retiring" if frame.get("retiring") else None,
                        ]
                        badge = (
                            " [" + ",".join(f for f in flags if f) + "]"
                            if any(flags)
                            else ""
                        )
                        lines.append(
                            f"- {frame['id']}{badge} (r{frame['revision']}): {frame['body']}"
                        )
                return "\n".join(lines)

            if sub == "recall":
                query = " ".join(tokens[1:]).strip()
                if not query:
                    return "Usage: /morphize recall <query>"
                page = engine.recall(sid, {"mode": "search", "query": query, "limit": 10})
                hits = page.get("hits", [])
                if not hits:
                    return f'No Memory hits for "{query}".'
                return "\n".join(
                    f"- [{h['item_id']}{' ' + h['ref_alias'] if h.get('ref_alias') else ''}] (turn {h['turn']}): {h['preview']}"
                    for h in hits
                )

            raw_spec = args_text.strip()
            lowered = raw_spec.lower()
            if lowered in ("auto", "reset"):
                updated = engine.set_hard_token_limit(sid, None)
            else:
                parsed = parse_memory_limit_spec(raw_spec)
                if parsed is None:
                    return (
                        f'Invalid limit "{raw_spec}". Use "auto" or a token budget between 2048 and 2000000 (e.g. 64k).'
                    )
                updated = engine.set_hard_token_limit(sid, parsed)

            turn = self._session_turns.get(sid, 1)
            budget_opts = self._resolve_budget_options(engine, sid, turn)
            pressure = engine.evaluate_pressure(sid, budget_opts)
            self._update_gate_from_pressure(sid, turn, pressure)
            return (
                f"Morphize token limit reset to auto for {sid}."
                if updated is None
                else f"Morphize token limit set to {updated:,} for {sid}."
            )

    def on_session_reset(self) -> None:
        with self._lock:
            super().on_session_reset()
            self._gates.pop(self._session_id, None)
            self._last_pressure.pop(self._session_id, None)
            self._session_turns.pop(self._session_id, None)

    def on_session_end(
        self, session_id: str, messages: List[Dict[str, Any]]
    ) -> None:
        with self._lock:
            sid = (session_id or "").strip() or self._session_id
            if self._engine is not None and messages:
                self._engine.ensure_context(sid)
                normalized = normalize_openai_messages(messages, base_turn=1)
                if normalized.observations:
                    self._engine.ingest_observations(sid, normalized.observations)
            self._gates.pop(sid, None)
            self._last_pressure.pop(sid, None)

    def close(self) -> None:
        with self._lock:
            if self._engine is not None and self._owns_engine:
                self._engine.close()
            self._engine = None
            self._gates.clear()
            self._last_pressure.clear()
            self._session_turns.clear()
