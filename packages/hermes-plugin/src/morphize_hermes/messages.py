"""Message normalization and snapshot detection for OpenAI-format Hermes transcripts."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple

MORPHIZE_SNAPSHOT_META_KEY = "__morphize_snapshot"
MORPHIZE_SNAPSHOT_MARKER = "<!-- morphize-context-snapshot -->"
MORPHIZE_PROTOCOL_MARKER = "(morphize-protocol"

_SKIP_TOOLS = frozenset({"context_tx", "recall"})
_SYSTEM_ROLES = frozenset({"system", "developer"})


def is_morphize_snapshot_message(msg: Optional[Dict[str, Any]]) -> bool:
    if not isinstance(msg, dict):
        return False
    if msg.get(MORPHIZE_SNAPSHOT_META_KEY) is True:
        return True
    content = msg.get("content")
    if isinstance(content, str):
        return MORPHIZE_SNAPSHOT_MARKER in content
    if isinstance(content, list):
        for block in content:
            if (
                isinstance(block, dict)
                and isinstance(block.get("text"), str)
                and MORPHIZE_SNAPSHOT_MARKER in block["text"]
            ):
                return True
    return False


def create_snapshot_message(rendered_sexpr: str) -> Dict[str, Any]:
    return {
        "role": "user",
        MORPHIZE_SNAPSHOT_META_KEY: True,
        "content": f"{MORPHIZE_SNAPSHOT_MARKER}\n{rendered_sexpr}",
    }


def extract_message_text(msg: Dict[str, Any]) -> str:
    parts: List[str] = []
    content = msg.get("content")
    if isinstance(content, str):
        trimmed = content.strip()
        if trimmed:
            parts.append(trimmed)
    elif isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            btype = str(block.get("type") or "")
            if btype == "thinking":
                continue
            text = block.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
                continue
            if btype in ("toolCall", "tool-call", "tool_use") and isinstance(
                block.get("name"), str
            ):
                tname = block["name"]
                if tname in _SKIP_TOOLS:
                    continue
                payload = block.get("arguments", block.get("input"))
                arg_text = _stringify_args(payload)
                parts.append(
                    f"[tool-call {tname} {arg_text}]" if arg_text else f"[tool-call {tname}]"
                )

    tool_calls = msg.get("tool_calls")
    if isinstance(tool_calls, list):
        for call in tool_calls:
            if not isinstance(call, dict):
                continue
            fn = call.get("function")
            if isinstance(fn, dict):
                tname = str(fn.get("name") or "")
                raw_args = fn.get("arguments")
            else:
                tname = str(call.get("name") or "")
                raw_args = call.get("arguments", call.get("input"))
            if not tname or tname in _SKIP_TOOLS:
                continue
            arg_text = _stringify_args(raw_args)
            parts.append(
                f"[tool-call {tname} {arg_text}]" if arg_text else f"[tool-call {tname}]"
            )

    return "\n".join(parts).strip()


def _stringify_args(payload: Any) -> str:
    if payload is None:
        return ""
    if isinstance(payload, str):
        return payload.strip()
    try:
        return json.dumps(payload, ensure_ascii=False, sort_keys=True)
    except (TypeError, ValueError):
        return str(payload)


def _read_tool_name(msg: Dict[str, Any]) -> Optional[str]:
    for key in ("name", "tool_name", "toolName"):
        val = msg.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def _stable_external_id(
    msg: Dict[str, Any], kind: str, body: str, occurrence: int
) -> str:
    msg_id = msg.get("id")
    if isinstance(msg_id, str) and msg_id.strip():
        return f"id:{msg_id.strip()}"
    call_id = msg.get("tool_call_id") or msg.get("toolCallId")
    if isinstance(call_id, str) and call_id.strip() and kind in (
        "tool_result",
        "assistant_message",
    ):
        return f"{kind}:call:{call_id.strip()}"
    ts = str(msg.get("timestamp", ""))
    tool_name = _read_tool_name(msg) or ""
    hasher = hashlib.sha256()
    for part in (kind, tool_name, ts, str(occurrence), body):
        hasher.update(part.encode("utf-8"))
        hasher.update(b"\x00")
    return f"hash:{kind}:{hasher.hexdigest()[:24]}"


@dataclass
class NormalizedMessages:
    observations: List[Dict[str, Any]]
    tail_external_ids: List[str]
    tail_messages: List[Dict[str, Any]]
    turn_count: int


def extract_current_turn_tail(
    messages: Sequence[Dict[str, Any]],
) -> Tuple[int, List[Dict[str, Any]]]:
    last_user_idx = -1
    for i in range(len(messages) - 1, -1, -1):
        msg = messages[i]
        if not isinstance(msg, dict) or is_morphize_snapshot_message(msg):
            continue
        if msg.get("role") == "user":
            last_user_idx = i
            break

    if last_user_idx >= 0:
        tail = [
            msg
            for msg in messages[last_user_idx:]
            if isinstance(msg, dict)
            and not is_morphize_snapshot_message(msg)
            and msg.get("role") not in _SYSTEM_ROLES
        ]
        return last_user_idx, tail

    start = 0
    for i in range(len(messages) - 1, -1, -1):
        if is_morphize_snapshot_message(messages[i]):
            start = i + 1
            break
    tail = [
        msg
        for msg in messages[start:]
        if isinstance(msg, dict)
        and not is_morphize_snapshot_message(msg)
        and msg.get("role") not in _SYSTEM_ROLES
    ]
    return start, tail


def normalize_openai_messages(
    messages: Sequence[Dict[str, Any]],
    *,
    base_turn: int = 1,
    current_turn_start_index: Optional[int] = None,
) -> NormalizedMessages:
    turn = max(1, base_turn)
    observations: List[Dict[str, Any]] = []
    tail_external_ids: List[str] = []
    tail_messages: List[Dict[str, Any]] = []
    tail_start = len(messages) if current_turn_start_index is None else current_turn_start_index
    seen_counts: Dict[str, int] = {}
    seen_first_user = False

    for idx, msg in enumerate(messages):
        if not isinstance(msg, dict):
            continue
        if is_morphize_snapshot_message(msg):
            continue
        role = str(msg.get("role") or "")
        if role in _SYSTEM_ROLES:
            continue

        if role == "user":
            if seen_first_user:
                turn += 1
            else:
                seen_first_user = True

        tool_name: Optional[str] = None
        body = extract_message_text(msg)
        if role == "user":
            kind = "user_message"
        elif role == "assistant":
            kind = "assistant_message"
        elif role in ("tool", "toolResult"):
            tool_name = _read_tool_name(msg)
            if tool_name in _SKIP_TOOLS:
                continue
            if "TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE" in body:
                continue
            if msg.get("isError") is True and body and not body.startswith("ERROR:"):
                body = f"ERROR: {body}"
            kind = "tool_result"
        else:
            continue

        if not body:
            continue

        key = f"{kind}\x00{tool_name or ''}\x00{body}"
        occurrence = seen_counts.get(key, 0) + 1
        seen_counts[key] = occurrence
        ext_id = _stable_external_id(msg, kind, body, occurrence)

        obs: Dict[str, Any] = {
            "external_id": ext_id,
            "turn": turn,
            "kind": kind,
            "body": body,
        }
        if tool_name:
            obs["tool_name"] = tool_name
        observations.append(obs)

        if idx >= tail_start:
            tail_external_ids.append(ext_id)
            tail_messages.append(msg)

    return NormalizedMessages(
        observations=observations,
        tail_external_ids=tail_external_ids,
        tail_messages=tail_messages,
        turn_count=turn,
    )
