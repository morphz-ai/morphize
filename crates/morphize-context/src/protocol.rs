use crate::model::CONTEXT_PROTOCOL_VERSION;
use crate::sexpr::SExpr;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameter_description: String,
}

fn atom(value: impl ToString) -> SExpr {
    SExpr::Atom(value.to_string())
}

fn pair(key: &str, value: SExpr) -> SExpr {
    SExpr::List(vec![atom(key), value])
}

fn list(key: &str, values: Vec<SExpr>) -> SExpr {
    let mut items = Vec::with_capacity(values.len() + 1);
    items.push(atom(key));
    items.extend(values);
    SExpr::List(items)
}

/// Renders the static, KV-cache-friendly system prompt protocol card for Morphize.
pub fn render_static_protocol(extra_clauses: &[(&str, &str)]) -> String {
    let mut clauses = vec![
        pair("version", atom(CONTEXT_PROTOCOL_VERSION)),
        pair(
            "layout",
            atom("Structured Context arrives as one canonical S-expression containing (meta ...), (inbox ...) with recent unabsorbed @eN events, and (mind ...) with persistent distilled frames. Current-turn user messages appear cleanly below Context and carry (status current-turn-below) inside inbox so their @eN reference can be cited immediately."),
        ),
        pair(
            "evolution-rule",
            atom("Use context_tx at turn boundaries or after completing meaningful steps: distill durable facts, decisions, plans, and constraints into Mind frames via (derive ID (from @eN...) BODY), update evolving frames with (revise ID ...), and reclaim tokens by calling (retire @eN...) with (reason \"...\") once raw inbox events are absorbed into Mind."),
        ),
        pair(
            "context-tx-grammar",
            atom("(context-tx (base-version N) [(reason \"...\")] OP...) where OP is: (create ID BODY) | (derive ID (from SOURCE...) BODY) | (revise ID [(from SOURCE...)] BODY) | (retire ID...) | (restore ID...) | (protect ID...) | (unprotect ID...) | (place FRAME first|last|(before F)|(after F)) | (relate SUBJ REL OBJ) | (unrelate SUBJ REL OBJ) | (checkpoint ID) | (rollback CP_ID) | (drop-checkpoint ID...). Never nest operations inside create/derive/revise BODY. Always pass current rev from (meta (rev N)) as base-version."),
        ),
        pair(
            "recall-rule",
            atom("Retired or evicted observations and retired frames are excluded from Inbox/Mind to preserve budget, never deleted. When recall-hint reports non-resident observations or you need archived details, invoke the recall tool by search query, ID/ref (@eN or frame ID), seq range, or retired_frames."),
        ),
        pair(
            "pressure-rule",
            atom("Monitor (meta (pressure ...)) levels: normal, notice, warning, critical. If pressure reaches critical, the host enters critical-maintenance and temporarily blocks external tools until context_tx releases capacity below critical-limit."),
        ),
    ];
    for (key, value) in extra_clauses {
        clauses.push(pair(key, atom(value)));
    }
    list("morphize-protocol", clauses).to_string()
}

pub fn context_tx_tool_spec() -> ToolSpec {
    ToolSpec {
        name: "context_tx".to_string(),
        description: "Atomically mutate persistent structured Mind Context and retire absorbed inbox observations via (context-tx (base-version N) (reason \"...\") OP...). Non-rollback operations auto-rebase when touched frames/relations/lifecycles are uncontended; otherwise reread Context and retry. Use @eN refs verbatim from inbox; create forbids (from ...); derive requires (from ...); retire/unprotect/unrelate/rollback/drop-checkpoint require transaction-level (reason \"...\"). Prefer batching related edits into one context_tx; concurrent calls are serialized per context.".to_string(),
        parameter_description: "S-expression starting with (context-tx (base-version N) ...)".to_string(),
    }
}

pub fn recall_tool_spec() -> ToolSpec {
    ToolSpec {
        name: "recall".to_string(),
        description: "Query non-resident or retired observations and retired Mind frames from persistent SQLite/FTS5 storage. Search excludes items already resident in current Context unless include_resident=true. Supports modes: search (default lexical query), by_id (exact @eN / obs-N / frame IDs), range (from_seq..to_seq), and retired_frames.".to_string(),
        parameter_description: "Query mode, lexical search terms, exact IDs/@eN refs, or seq range".to_string(),
    }
}
