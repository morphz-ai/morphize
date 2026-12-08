"""OpenAI tool schemas and dispatch helpers for Morphize context_tx and recall."""

from __future__ import annotations

import json
from typing import Any, Callable, Dict, List, Optional

from morphize import MorphizeEngine, context_tx_tool_spec, recall_tool_spec


def build_tool_schemas(
    *, include_context_tx: bool = True, include_recall: bool = True
) -> List[Dict[str, Any]]:
    schemas: List[Dict[str, Any]] = []
    if include_context_tx:
        spec = context_tx_tool_spec()
        schemas.append(
            {
                "name": spec["name"],
                "description": (
                    f"{spec['description']}\n\n"
                    f"Argument schema note: {spec['parameter_description']}"
                ),
                "parameters": {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": {
                        "tx": {
                            "type": "string",
                            "description": (
                                "S-expression transaction: "
                                '(context-tx (base-version N) (reason "...") ...ops)'
                            ),
                        }
                    },
                    "required": ["tx"],
                },
            }
        )
    if include_recall:
        spec = recall_tool_spec()
        schemas.append(
            {
                "name": spec["name"],
                "description": (
                    f"{spec['description']}\n\n"
                    f"Argument schema note: {spec['parameter_description']}"
                ),
                "parameters": {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": {
                        "mode": {
                            "type": "string",
                            "enum": ["search", "by_id", "range", "retired_frames"],
                            "description": "Retrieval mode (defaults to search).",
                        },
                        "query": {
                            "type": "string",
                            "description": "Lexical search query for search mode (supports English & CJK).",
                        },
                        "ids": {
                            "type": "array",
                            "items": {"type": "string"},
                            "description": 'Exact refs/IDs for by_id mode (e.g. ["@e1", "f-1", "obs-3"]).',
                        },
                        "from_seq": {
                            "type": "integer",
                            "description": "Inclusive start observation sequence number for range mode.",
                        },
                        "to_seq": {
                            "type": "integer",
                            "description": "Inclusive end observation sequence number for range mode.",
                        },
                        "limit": {
                            "type": "integer",
                            "description": "Max hits per page (1..50, default 10).",
                        },
                        "cursor": {
                            "type": "string",
                            "description": "Opaque pagination cursor from a previous recall result.",
                        },
                        "include_resident": {
                            "type": "boolean",
                            "description": "Include items currently resident in Context (default false).",
                        },
                    },
                },
            }
        )
    return schemas


def dispatch_tool_call(
    engine: MorphizeEngine,
    context_id: str,
    tool_name: str,
    args: Dict[str, Any],
    *,
    on_context_tx_committed: Optional[Callable[[Dict[str, Any]], None]] = None,
) -> str:
    engine.ensure_context(context_id)

    if tool_name == "context_tx":
        tx_raw = args.get("tx")
        tx = tx_raw.strip() if isinstance(tx_raw, str) else ""
        if not tx:
            return json.dumps(
                {"error": 'context_tx requires a non-empty "tx" S-expression string.'}
            )
        receipt = engine.apply_context_tx(context_id, tx)
        if on_context_tx_committed is not None:
            on_context_tx_committed(receipt)
        return json.dumps(
            {
                "status": receipt["status"],
                "new_version": receipt["new_version"],
                "rebased": receipt["rebased"],
                "state_hash": receipt["state_hash"],
                "receipt_sexpr": receipt["receipt_sexpr"],
            },
            ensure_ascii=False,
        )

    if tool_name == "recall":
        req: Dict[str, Any] = {}
        if isinstance(args.get("mode"), str):
            req["mode"] = args["mode"]
        if isinstance(args.get("query"), str):
            req["query"] = args["query"]
        if isinstance(args.get("ids"), list):
            req["ids"] = [str(item) for item in args["ids"]]
        if isinstance(args.get("from_seq"), int):
            req["from_seq"] = args["from_seq"]
        if isinstance(args.get("to_seq"), int):
            req["to_seq"] = args["to_seq"]
        if isinstance(args.get("limit"), int):
            req["limit"] = args["limit"]
        if isinstance(args.get("cursor"), str):
            req["cursor"] = args["cursor"]
        if isinstance(args.get("include_resident"), bool):
            req["include_resident"] = args["include_resident"]

        page = engine.recall(context_id, req)
        return json.dumps(
            {
                "mode": page["mode"],
                "segmenter": page["segmenter"],
                "hits": page["hits"],
                "has_more": page["has_more"],
                "next_cursor": page["next_cursor"],
                "rendered_sexpr": page["rendered_sexpr"],
            },
            ensure_ascii=False,
        )

    return json.dumps({"error": f"Unknown Morphize tool: {tool_name}"})
