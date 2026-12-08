pub mod context_ast;
pub mod context_db;
pub mod context_db_runtime;
pub mod context_state;
pub mod context_store;
pub mod sexpr;

pub mod model;
pub mod protocol;
pub mod render;
pub mod tx;

pub use context_state::{
    ContextFrame, ContextMutationClocks, ContextRelation, FrameIdentityProvenance,
    FrameProvenanceState, FrameRetirement, MindCheckpoint, MindState,
};
pub use context_store::{
    context_state_commitment, context_state_hash, relation_logical_id, ContextCollection,
    ContextMutationPlan, ContextNodeValue, ContextStateCommitment, ContextStateHead,
    ContextStateMutation, ContextStateRecord,
};
pub use model::{
    ContextChange, ContextPressure, ContextReferences, ContextViewManifest, HostStateSlot,
    ObservationKind, ObservationRecord, PressureLevel, ProjectOptions, ProjectedContext,
    TxPlanResult,
};
pub use protocol::{context_tx_tool_spec, recall_tool_spec, render_static_protocol, ToolSpec};
pub use render::{
    estimate_text_tokens, place_frame, render_context, truncate_chars_preview,
    CRITICAL_MAINTENANCE_PREVIEW_CHARS,
};
pub use tx::{
    apply_context_transaction, finalize_eligible_retirements, parse_context_transaction,
    transaction_reference_candidates, FrameRetirementPolicy, ParsedTransaction,
};
