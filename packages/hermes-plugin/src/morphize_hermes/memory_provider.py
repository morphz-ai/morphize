"""Morphize MemoryProvider implementation for Nous Research Hermes Agent."""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

from morphize import MorphizeEngine

from ._compat import MemoryProviderBase, RecallStatus, is_trivial_prompt
from .config import MorphizeHermesConfig, resolve_config, resolve_db_path
from .messages import normalize_openai_messages
from .tools import build_tool_schemas, dispatch_tool_call

_DEFAULT_SESSION_ID = "hermes-default"


class MorphizeMemoryProvider(MemoryProviderBase):
    """Persistent SQLite FTS5 MemoryProvider backed by Morphize."""

    def __init__(self, config: Optional[MorphizeHermesConfig] = None) -> None:
        self._config = config or resolve_config()
        self._lock = threading.RLock()
        self._engine: Optional[MorphizeEngine] = None
        self._db_path: Optional[str] = None
        self._hermes_home: Optional[str] = None
        self._session_id: str = _DEFAULT_SESSION_ID
        self._read_only_context: bool = False
        self._turn_counters: Dict[str, int] = {}
        self._queued_queries: Dict[str, str] = {}
        self._last_recall_status: Optional[RecallStatus] = None

    @property
    def name(self) -> str:
        return "morphize"

    def is_available(self) -> bool:
        return MorphizeEngine is not None

    def initialize(self, session_id: str, **kwargs: Any) -> None:
        with self._lock:
            sid = (session_id or "").strip() or _DEFAULT_SESSION_ID
            self._session_id = sid
            hermes_home = kwargs.get("hermes_home")
            if isinstance(hermes_home, str) and hermes_home.strip():
                self._hermes_home = hermes_home.strip()

            agent_context = str(kwargs.get("agent_context") or "primary")
            self._read_only_context = agent_context != "primary"

            db_path = resolve_db_path(self._config.db_path, self._hermes_home)
            if self._engine is not None and self._db_path != db_path:
                self._engine.close()
                self._engine = None

            if self._engine is None:
                Path(db_path).parent.mkdir(parents=True, exist_ok=True)
                self._db_path = db_path
                self._engine = MorphizeEngine.open(db_path)

            self._engine.ensure_context(sid)

    def _require_engine(self) -> MorphizeEngine:
        if self._engine is None:
            self.initialize(self._session_id, hermes_home=self._hermes_home)
        assert self._engine is not None
        return self._engine

    def system_prompt_block(self) -> str:
        return (
            "Morphize persistent Memory (SQLite FTS5 Archive) is active. "
            "Use `recall` to retrieve archived observations, CJK/English keywords, "
            "or retired Mind frames across turns."
        )

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        with self._lock:
            sid = (session_id or "").strip() or self._session_id
            effective_query = (query or "").strip() or self._queued_queries.pop(sid, "")
            if is_trivial_prompt(effective_query):
                self._last_recall_status = None
                return ""

            engine = self._require_engine()
            engine.ensure_context(sid)
            page = engine.recall(
                sid,
                {
                    "mode": "search",
                    "query": effective_query,
                    "limit": self._config.prefetch_limit,
                    "include_resident": True,
                },
            )
            hits = page.get("hits", [])
            if not hits:
                self._last_recall_status = None
                return ""

            self._last_recall_status = RecallStatus(
                provider_label="Morphize", count=len(hits)
            )
            lines = ["[Morphize Memory Recall]"]
            for hit in hits:
                ref = hit.get("ref_alias") or hit["item_id"]
                lines.append(f"- {ref} (turn {hit['turn']}): {hit['preview']}")
            return "\n".join(lines)

    def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
        with self._lock:
            sid = (session_id or "").strip() or self._session_id
            cleaned = (query or "").strip()
            if cleaned:
                self._queued_queries[sid] = cleaned

    def recall_status(self) -> Optional[RecallStatus]:
        with self._lock:
            return self._last_recall_status

    def sync_turn(
        self,
        user_content: str,
        assistant_content: str,
        *,
        session_id: str = "",
        messages: Optional[List[Dict[str, Any]]] = None,
        turn_author: Optional[Dict[str, Any]] = None,
    ) -> None:
        with self._lock:
            if self._read_only_context:
                return
            sid = (session_id or "").strip() or self._session_id
            engine = self._require_engine()
            engine.ensure_context(sid)

            if messages:
                normalized = normalize_openai_messages(messages, base_turn=1)
                if normalized.observations:
                    engine.ingest_observations(sid, normalized.observations)
                self._turn_counters[sid] = max(1, normalized.turn_count)
                return

            turn = self._turn_counters.get(sid, 0) + 1
            self._turn_counters[sid] = turn
            synth: List[Dict[str, Any]] = []
            if user_content and user_content.strip():
                synth.append({"role": "user", "content": user_content.strip()})
            if assistant_content and assistant_content.strip():
                synth.append(
                    {"role": "assistant", "content": assistant_content.strip()}
                )
            if not synth:
                return
            normalized = normalize_openai_messages(synth, base_turn=turn)
            if normalized.observations:
                engine.ingest_observations(sid, normalized.observations)

    def on_session_switch(
        self,
        new_session_id: str,
        *,
        parent_session_id: str = "",
        reset: bool = False,
        rewound: bool = False,
        **kwargs: Any,
    ) -> None:
        with self._lock:
            sid = (new_session_id or "").strip() or _DEFAULT_SESSION_ID
            self._session_id = sid
            if reset:
                self._queued_queries.pop(sid, None)
                self._last_recall_status = None
            engine = self._require_engine()
            engine.ensure_context(sid)

    def on_pre_compress(self, messages: List[Dict[str, Any]]) -> str:
        with self._lock:
            if not messages:
                return ""
            engine = self._require_engine()
            sid = self._session_id
            engine.ensure_context(sid)
            if not self._read_only_context:
                normalized = normalize_openai_messages(messages, base_turn=1)
                if normalized.observations:
                    engine.ingest_observations(sid, normalized.observations)
            info = engine.inspect(sid)
            frames = [f for f in info.get("frames", []) if not f.get("retired")]
            if not frames:
                return ""
            lines = ["[Morphize Protected & Active Mind Frames]"]
            for frame in frames[:12]:
                tag = " [protected]" if frame.get("protected") else ""
                lines.append(f"- {frame['id']}{tag}: {frame['body']}")
            return "\n".join(lines)

    def on_session_end(self, messages: List[Dict[str, Any]]) -> None:
        with self._lock:
            if messages and not self._read_only_context:
                engine = self._require_engine()
                engine.ensure_context(self._session_id)
                normalized = normalize_openai_messages(messages, base_turn=1)
                if normalized.observations:
                    engine.ingest_observations(
                        self._session_id, normalized.observations
                    )

    def get_tool_schemas(self) -> List[Dict[str, Any]]:
        return build_tool_schemas(include_context_tx=False, include_recall=True)

    def handle_tool_call(
        self, tool_name: str, args: Dict[str, Any], **kwargs: Any
    ) -> str:
        with self._lock:
            engine = self._require_engine()
            sid = str(kwargs.get("session_id") or "").strip() or self._session_id
            return dispatch_tool_call(
                engine,
                sid,
                tool_name,
                args if isinstance(args, dict) else {},
            )

    def get_config_schema(self) -> List[Dict[str, Any]]:
        return [
            {
                "key": "db_path",
                "description": "Custom SQLite DB path (defaults to $HERMES_HOME/morphize.db)",
                "type": "text",
                "required": False,
                "env_var": "MORPHIZE_DB_PATH",
            },
            {
                "key": "prefetch_limit",
                "description": "Max archived Memory hits injected during turn prefetch (1-20)",
                "type": "integer",
                "default": 6,
                "minimum": 1,
                "maximum": 20,
                "required": False,
            },
        ]

    def shutdown(self) -> None:
        with self._lock:
            if self._engine is not None:
                self._engine.close()
                self._engine = None
            self._queued_queries.clear()
            self._turn_counters.clear()
            self._last_recall_status = None
