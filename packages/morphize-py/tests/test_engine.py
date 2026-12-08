import concurrent.futures
import json
from pathlib import Path

import pytest

from morphize import (
    MorphizeEngine,
    context_tx_tool_spec,
    recall_tool_spec,
    static_protocol,
)


def test_python_native_round_trip_and_cjk_recall(tmp_path: Path) -> None:
    db_path = tmp_path / "morphize-py.db"
    with MorphizeEngine.open(str(db_path)) as engine:
        head = engine.ensure_context("py-ctx-1")
        assert head["mind_version"] == 0

        ingest = engine.ingest_observations(
            "py-ctx-1",
            [
                {
                    "external_id": "u-1",
                    "host_seq": 1,
                    "turn": 1,
                    "kind": "user_message",
                    "body": "Project Apollo requires 权限校验 and instant 回滚.",
                }
            ],
        )
        assert ingest["inserted_count"] == 1
        assert ingest["items"][0]["ref_alias"] == "@e1"

        proj1 = engine.project(
            "py-ctx-1",
            {
                "turn": 1,
                "token_budget": 24000,
                "soft_token_limit": 16800,
                "maintenance_reserve_tokens": 4000,
                "current_turn_pointer_ids": ["obs-1"],
            },
        )
        assert "current-turn-below" in proj1["rendered_sexpr"]
        assert "instant" not in proj1["rendered_sexpr"]
        assert proj1["pressure"]["level"] == "normal"
        assert proj1["pressure"]["hard_limit"] == 24000
        assert proj1["pressure"]["critical_limit"] == 20000

        preview = engine.preview_projection("py-ctx-1", {"turn": 1})
        assert preview["mind_version"] == 0

        eval1 = engine.evaluate_pressure(
            "py-ctx-1",
            {
                "turn": 1,
                "token_budget": 24000,
                "soft_token_limit": 16800,
                "maintenance_reserve_tokens": 4000,
                "current_turn_pointer_ids": ["obs-1"],
            },
        )
        assert eval1["estimated_tokens"] == proj1["pressure"]["estimated_tokens"]

        assert engine.get_hard_token_limit("py-ctx-1") is None
        assert engine.set_hard_token_limit("py-ctx-1", 64000) == 64000
        assert engine.get_hard_token_limit("py-ctx-1") == 64000
        assert engine.set_hard_token_limit("py-ctx-1", None) is None

        active = engine.list_active_observations("py-ctx-1", None, 10)
        assert len(active["items"]) == 1

        tx = engine.apply_context_tx(
            "py-ctx-1",
            '(context-tx (base-version 0) (reason "capture policy") '
            '(derive f1 (from @e1) (fact "Apollo RBAC + rollback")) (protect f1) (retire @e1))',
        )
        assert tx["new_version"] == 1

        info = engine.inspect("py-ctx-1")
        assert info["active_frames"] == 1
        assert info["protected_count"] == 1
        assert info["retired_observations"] == 1

        proj2 = engine.project("py-ctx-1", {"turn": 2})
        assert "Apollo RBAC" in proj2["rendered_sexpr"]

        hits = engine.recall("py-ctx-1", {"mode": "search", "query": "权限"})
        assert len(hits["hits"]) == 1
        assert hits["hits"][0]["item_id"] == "obs-1"
        assert hits["hits"][0]["retired"] is True

        assert "(morphize-protocol" in static_protocol()
        assert "(extra-rule" in engine.static_protocol(
            [{"name": "extra-rule", "body": '(rule "ok")'}]
        )
        assert context_tx_tool_spec()["name"] == "context_tx"
        assert recall_tool_spec()["name"] == "recall"


def test_python_bindings_gil_release_concurrent_contexts(tmp_path: Path) -> None:
    db_path = tmp_path / "concurrent.db"
    with MorphizeEngine.open(str(db_path)) as engine:

        def _worker(idx: int) -> int:
            cid = f"worker-{idx}"
            engine.ensure_context(cid)
            engine.ingest_observations(
                cid,
                [
                    {
                        "external_id": f"ext-{idx}",
                        "turn": 1,
                        "kind": "user_message",
                        "body": f"Worker {idx} telemetry check.",
                    }
                ],
            )
            proj = engine.project(cid, {"turn": 1, "token_budget": 16000})
            return int(proj["estimated_tokens"])

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            tokens = list(pool.map(_worker, range(8)))
        assert all(t > 0 for t in tokens)

    with pytest.raises(ValueError):
        with MorphizeEngine.open(str(db_path)) as eng2:
            eng2.recall("x", {"mode": "invalid_mode"})
