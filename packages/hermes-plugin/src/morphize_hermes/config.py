"""Configuration and token-budget calculation for Morphize Hermes plugin."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Mapping, Optional

MIN_HARD_LIMIT = 2_048
MAX_HARD_LIMIT = 2_000_000
DEFAULT_TOKEN_BUDGET = 128_000

_LIMIT_RE = re.compile(r"^(\d+)\s*([km])?$", re.IGNORECASE)


@dataclass(frozen=True)
class MorphizeHermesConfig:
    db_path: Optional[str] = None
    token_budget: Optional[int] = None
    soft_token_limit: Optional[int] = None
    maintenance_reserve_tokens: Optional[int] = None
    inbox_limit: int = 40
    inbox_token_budget: Optional[int] = None
    inbox_char_budget: Optional[int] = None
    max_maintenance_tx_per_turn: int = 6
    prefetch_limit: int = 6
    include_current_turn_messages: bool = True


def _optional_int(
    raw: Any, minimum: int, maximum: int, env_val: Optional[str] = None
) -> Optional[int]:
    candidate = raw
    if candidate is None and env_val:
        try:
            candidate = int(env_val.strip())
        except ValueError:
            candidate = None
    if isinstance(candidate, bool) or not isinstance(candidate, (int, float)):
        return None
    val = int(candidate)
    if val < minimum or val > maximum:
        return None
    return val


def resolve_db_path(
    configured: Optional[str] = None,
    hermes_home: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> str:
    env_map = env if env is not None else os.environ
    if isinstance(configured, str) and configured.strip():
        return configured.strip()
    env_db = env_map.get("MORPHIZE_DB_PATH", "").strip()
    if env_db:
        return env_db
    if isinstance(hermes_home, str) and hermes_home.strip():
        return str(Path(hermes_home.strip()) / "morphize.db")
    env_home = env_map.get("HERMES_HOME", "").strip()
    base = Path(env_home) if env_home else (Path.home() / ".hermes")
    return str(base / "morphize.db")


def resolve_config(
    raw: Optional[Mapping[str, Any]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> MorphizeHermesConfig:
    data = raw if isinstance(raw, Mapping) else {}
    env_map = env if env is not None else os.environ

    db_path = data.get("db_path")
    if isinstance(db_path, str):
        db_path = db_path.strip() or None
    else:
        db_path = None

    return MorphizeHermesConfig(
        db_path=db_path,
        token_budget=_optional_int(
            data.get("token_budget"),
            MIN_HARD_LIMIT,
            MAX_HARD_LIMIT,
            env_map.get("MORPHIZE_TOKEN_BUDGET"),
        ),
        soft_token_limit=_optional_int(
            data.get("soft_token_limit"),
            1_024,
            MAX_HARD_LIMIT,
            env_map.get("MORPHIZE_SOFT_TOKEN_LIMIT"),
        ),
        maintenance_reserve_tokens=_optional_int(
            data.get("maintenance_reserve_tokens"),
            512,
            500_000,
            env_map.get("MORPHIZE_RESERVE_TOKENS"),
        ),
        inbox_limit=_optional_int(
            data.get("inbox_limit"),
            1,
            500,
            env_map.get("MORPHIZE_INBOX_LIMIT"),
        )
        or 40,
        inbox_token_budget=_optional_int(
            data.get("inbox_token_budget"), 256, 500_000
        ),
        inbox_char_budget=_optional_int(
            data.get("inbox_char_budget"), 1_024, MAX_HARD_LIMIT
        ),
        max_maintenance_tx_per_turn=_optional_int(
            data.get("max_maintenance_tx_per_turn"), 1, 32
        )
        or 6,
        prefetch_limit=_optional_int(data.get("prefetch_limit"), 1, 20) or 6,
        include_current_turn_messages=bool(
            data.get("include_current_turn_messages", True)
        ),
    )


def parse_memory_limit_spec(raw: str) -> Optional[int]:
    match = _LIMIT_RE.match(raw.strip())
    if not match:
        return None
    base = int(match.group(1))
    unit = (match.group(2) or "").lower()
    multiplier = 1_000_000 if unit == "m" else 1_000 if unit == "k" else 1
    tokens = base * multiplier
    if tokens < MIN_HARD_LIMIT or tokens > MAX_HARD_LIMIT:
        return None
    return tokens


def compute_budget_options(
    *,
    config: MorphizeHermesConfig,
    turn: int,
    host_token_budget: Optional[int],
    session_hard_limit: Optional[int],
    current_turn_pointer_ids: Optional[list[str]] = None,
) -> Dict[str, Any]:
    if isinstance(host_token_budget, int) and host_token_budget > 0:
        normalized_host = max(MIN_HARD_LIMIT, min(host_token_budget, MAX_HARD_LIMIT))
    else:
        normalized_host = DEFAULT_TOKEN_BUDGET

    if session_hard_limit is not None:
        effective_hard = max(MIN_HARD_LIMIT, min(session_hard_limit, MAX_HARD_LIMIT))
    elif config.token_budget is not None:
        effective_hard = max(MIN_HARD_LIMIT, min(config.token_budget, MAX_HARD_LIMIT))
    else:
        effective_hard = normalized_host

    if config.maintenance_reserve_tokens is not None:
        effective_reserve = min(
            max(1, effective_hard - 1),
            max(1, config.maintenance_reserve_tokens),
        )
    else:
        effective_reserve = min(
            max(1, effective_hard - 1),
            max(1, effective_hard // 8),
        )

    critical_limit = max(1, effective_hard - effective_reserve)
    if config.soft_token_limit is not None:
        effective_soft = max(1, min(config.soft_token_limit, critical_limit))
    else:
        effective_soft = max(
            1, min(critical_limit, effective_hard - (effective_hard // 4))
        )

    options: Dict[str, Any] = {
        "turn": max(1, turn),
        "token_budget": effective_hard,
        "soft_token_limit": effective_soft,
        "maintenance_reserve_tokens": effective_reserve,
        "inbox_limit": config.inbox_limit,
    }
    if config.inbox_token_budget is not None:
        options["inbox_token_budget"] = config.inbox_token_budget
    if config.inbox_char_budget is not None:
        options["inbox_char_budget"] = config.inbox_char_budget
    if current_turn_pointer_ids:
        options["current_turn_pointer_ids"] = list(current_turn_pointer_ids)
    return options
