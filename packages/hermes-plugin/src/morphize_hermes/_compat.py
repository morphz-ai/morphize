"""Compatibility shims for Hermes Agent ABCs when running standalone in tests."""

from __future__ import annotations

import re
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

try:
    from agent.context_engine import ContextEngine as ContextEngineBase  # type: ignore[import-not-found]
except ImportError:

    class ContextEngineBase(ABC):  # type: ignore[no-redef]
        last_prompt_tokens: int = 0
        last_completion_tokens: int = 0
        last_total_tokens: int = 0
        threshold_tokens: int = 0
        context_length: int = 0
        compression_count: int = 0
        threshold_percent: float = 0.75
        protect_first_n: int = 3
        protect_last_n: int = 6
        emit_automatic_compaction_status: bool = True

        @property
        @abstractmethod
        def name(self) -> str:
            """Engine identifier."""

        @abstractmethod
        def update_from_response(self, usage: Dict[str, Any]) -> None: ...

        @abstractmethod
        def should_compress(self, prompt_tokens: Optional[int] = None) -> bool: ...

        def should_compress_info(
            self, prompt_tokens: Optional[int] = None
        ) -> tuple[bool, Optional[str]]:
            return self.should_compress(prompt_tokens), None

        @abstractmethod
        def compress(
            self,
            messages: List[Dict[str, Any]],
            current_tokens: Optional[int] = None,
            focus_topic: Optional[str] = None,
            force: bool = False,
            memory_context: str = "",
        ) -> List[Dict[str, Any]]: ...

        def select_context(
            self,
            request_messages: List[Dict[str, Any]],
            *,
            conversation_messages: Optional[List[Dict[str, Any]]] = None,
            incoming_message: Optional[Dict[str, Any]] = None,
            budget_tokens: int = 0,
        ) -> Optional[List[Dict[str, Any]]]:
            return None

        def on_turn_complete(
            self,
            messages: List[Dict[str, Any]],
            usage: Optional[Dict[str, Any]] = None,
            **kwargs: Any,
        ) -> None:
            return None

        def should_compress_preflight(self, messages: List[Dict[str, Any]]) -> bool:
            return False

        def should_defer_preflight_to_real_usage(self, rough_tokens: int) -> bool:
            return False

        def has_content_to_compress(self, messages: List[Dict[str, Any]]) -> bool:
            return True

        def on_session_start(self, session_id: str, **kwargs: Any) -> None:
            return None

        def on_session_end(
            self, session_id: str, messages: List[Dict[str, Any]]
        ) -> None:
            return None

        def on_session_reset(self) -> None:
            self.last_prompt_tokens = 0
            self.last_completion_tokens = 0
            self.last_total_tokens = 0
            self.compression_count = 0

        def get_tool_schemas(self) -> List[Dict[str, Any]]:
            return []

        def handle_tool_call(
            self, name: str, args: Dict[str, Any], **kwargs: Any
        ) -> str:
            raise NotImplementedError(name)

        def get_status(self) -> Dict[str, Any]:
            last_prompt = max(self.last_prompt_tokens, 0)
            usage_pct = (
                min(100.0, last_prompt / self.context_length * 100.0)
                if self.context_length
                else 0.0
            )
            return {
                "last_prompt_tokens": last_prompt,
                "threshold_tokens": self.threshold_tokens,
                "context_length": self.context_length,
                "usage_percent": usage_pct,
                "compression_count": self.compression_count,
            }

        def update_model(
            self,
            model: str,
            context_length: int,
            base_url: str = "",
            api_key: str = "",
            provider: str = "",
            api_mode: str = "",
        ) -> None:
            self.context_length = context_length
            self.threshold_tokens = int(context_length * self.threshold_percent)


try:
    from agent.memory_provider import (  # type: ignore[import-not-found]
        MemoryProvider as MemoryProviderBase,
        RecallStatus,
        is_trivial_prompt,
    )
except ImportError:
    _TRIVIAL_PROMPT_RE = re.compile(
        r"^(yes|no|ok|okay|sure|thanks|thank you|y|n|yep|nope|yeah|nah|"
        r"hi|hey|hello|yo|sup|"
        r"continue|go ahead|do it|proceed|got it|cool|nice|great|done|next|lgtm|k)"
        r'[\s!?.:;,"\'~\u2018\u2019\u201c\u201d\u2014\u2013\u2026()\[\]{}<>*&^%$#@!+=`\u00a0]*$',
        re.IGNORECASE,
    )

    @dataclass(frozen=True)
    class RecallStatus:  # type: ignore[no-redef]
        provider_label: str
        count: int
        glyph: str = "🧠"

    def is_trivial_prompt(text: Optional[str]) -> bool:  # type: ignore[no-redef]
        stripped = (text or "").strip()
        if not stripped or stripped.startswith("/"):
            return True
        return bool(_TRIVIAL_PROMPT_RE.match(stripped))

    class MemoryProviderBase(ABC):  # type: ignore[no-redef]
        pre_compress_checkpoint_api_version = 1

        @property
        @abstractmethod
        def name(self) -> str: ...

        @abstractmethod
        def is_available(self) -> bool: ...

        @abstractmethod
        def initialize(self, session_id: str, **kwargs: Any) -> None: ...

        def unavailable_reason(self) -> str:
            return ""

        def system_prompt_block(self) -> str:
            return ""

        def prefetch(self, query: str, *, session_id: str = "") -> str:
            return ""

        def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
            return None

        def recall_status(self) -> Optional[RecallStatus]:
            return None

        def sync_turn(
            self,
            user_content: str,
            assistant_content: str,
            *,
            session_id: str = "",
            messages: Optional[List[Dict[str, Any]]] = None,
            turn_author: Optional[Dict[str, Any]] = None,
        ) -> None:
            return None

        @abstractmethod
        def get_tool_schemas(self) -> List[Dict[str, Any]]: ...

        def handle_tool_call(
            self, tool_name: str, args: Dict[str, Any], **kwargs: Any
        ) -> str:
            raise NotImplementedError(tool_name)

        def shutdown(self) -> None:
            return None
