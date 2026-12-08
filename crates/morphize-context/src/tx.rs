use crate::context_state::{
    ContextFrame, ContextRelation, FrameIdentityProvenance, FrameProvenanceState, FrameRetirement,
    MindCheckpoint, MindState,
};
use crate::context_store::{
    context_state_commitment, relation_logical_id, ContextCollection, ContextMutationPlan,
    ContextNodeValue, ContextStateMutation,
};
use crate::model::{ContextChange, ContextReferences, TxPlanResult};
use crate::render::place_frame;
use crate::sexpr::{parse, SExpr};
use std::collections::{BTreeMap, BTreeSet, HashSet};

const CORE_PRIMITIVES: &[&str] = &[
    "create",
    "derive",
    "revise",
    "retire",
    "restore",
    "protect",
    "unprotect",
    "place",
    "relate",
    "unrelate",
    "checkpoint",
    "rollback",
    "drop-checkpoint",
];

#[derive(Debug, Clone)]
pub struct ParsedTransaction {
    pub base_version: u64,
    pub reason: Option<String>,
    pub operations: Vec<SExpr>,
}

#[derive(Debug, Clone, Copy)]
pub struct FrameRetirementPolicy {
    pub staged: bool,
    pub cognitive_tick: u64,
    pub cooling_ticks: u64,
}

impl FrameRetirementPolicy {
    pub fn immediate() -> Self {
        Self {
            staged: false,
            cognitive_tick: 0,
            cooling_ticks: 0,
        }
    }

    pub fn cognitive(cognitive_tick: u64, cooling_ticks: u64) -> Self {
        Self {
            staged: true,
            cognitive_tick,
            cooling_ticks,
        }
    }
}

pub fn parse_context_transaction(input: &str) -> Result<ParsedTransaction, String> {
    let expr = parse(input).map_err(|error| error.to_string())?;
    let list = as_list(&expr, "context transaction")?;
    expect_head(list, "context-tx")?;

    let mut base_version = None;
    let mut reason = None;
    let mut operations = Vec::new();
    for item in list.iter().skip(1) {
        let child = as_list(item, "context-tx child")?;
        let head = atom_at(child, 0, "operation")?;
        if head == "base-version" {
            if child.len() != 2 || base_version.is_some() {
                return Err("context-tx must contain exactly one (base-version N)".to_string());
            }
            base_version = Some(
                atom_at(child, 1, "base-version")?
                    .parse::<u64>()
                    .map_err(|_| "base-version must be a non-negative integer".to_string())?,
            );
        } else if head == "reason" {
            if child.len() != 2 || reason.is_some() {
                return Err("context-tx may contain at most one (reason \"...\")".to_string());
            }
            reason = Some(atom_at(child, 1, "reason")?.to_string());
        } else {
            operations.push(item.clone());
        }
    }

    if operations.is_empty() {
        return Err("context-tx requires at least one mutation operation".to_string());
    }
    let mut tx = ParsedTransaction {
        base_version: base_version.ok_or("missing (base-version N)")?,
        reason,
        operations,
    };
    normalize_transaction_bodies(&mut tx)?;
    Ok(tx)
}

/// Returns candidate identifiers referenced in the transaction so storage can
/// load only the referenced observations via indexed point lookups.
pub fn transaction_reference_candidates(tx: &ParsedTransaction) -> Result<BTreeSet<String>, String> {
    let mut candidates = BTreeSet::new();
    for operation in &tx.operations {
        let items = as_list(operation, "context operation")?;
        let name = atom_at(items, 0, "operation name")?;
        match name {
            "create" | "checkpoint" | "rollback" => {
                candidates.insert(atom_at(items, 1, "Context ID")?.to_string());
            }
            "derive" => {
                candidates.insert(atom_at(items, 1, "frame ID")?.to_string());
                let sources = as_list(items.get(2).ok_or("derive is missing from")?, "from")?;
                expect_head(sources, "from")?;
                for source in sources.iter().skip(1) {
                    candidates.insert(as_atom(source, "source")?.to_string());
                }
            }
            "revise" => {
                candidates.insert(atom_at(items, 1, "frame ID")?.to_string());
                if items.len() == 4 {
                    let sources = as_list(items.get(2).ok_or("revise is missing from")?, "from")?;
                    expect_head(sources, "from")?;
                    for source in sources.iter().skip(1) {
                        candidates.insert(as_atom(source, "source")?.to_string());
                    }
                }
            }
            "retire" | "restore" | "protect" | "unprotect" | "drop-checkpoint" => {
                for item in items.iter().skip(1) {
                    candidates.insert(as_atom(item, "Context ID")?.to_string());
                }
            }
            "relate" | "unrelate" => {
                candidates.insert(atom_at(items, 1, "relation subject")?.to_string());
                candidates.insert(atom_at(items, 3, "relation object")?.to_string());
            }
            "place" => {
                candidates.insert(atom_at(items, 1, "frame ID")?.to_string());
            }
            _ => {}
        }
    }
    Ok(candidates)
}

pub fn apply_context_transaction(
    context_id: &str,
    current: &MindState,
    current_state_hash: &str,
    tx_sexpr: &str,
    references: &ContextReferences,
    known_observation_ids: &HashSet<String>,
    retirement_policy: FrameRetirementPolicy,
) -> Result<TxPlanResult, String> {
    let mut parsed = parse_context_transaction(tx_sexpr)?;
    resolve_transaction_references(&mut parsed, references)?;

    let requested_base = parsed.base_version;
    let rebased = requested_base != current.version;
    if rebased {
        rebase_stale_context_transaction(current, &mut parsed)?;
    }

    let (next_state, changes, mutations) = apply_parsed_transaction(
        current,
        &parsed,
        known_observation_ids,
        retirement_policy,
    )?;
    let commitment = context_state_commitment(&next_state)?;
    let plan = ContextMutationPlan {
        context_id: context_id.to_string(),
        expected_revision: current.version,
        next_revision: next_state.version,
        expected_state_hash: current_state_hash.to_string(),
        next_state_hash: commitment.state_hash().to_string(),
        mutations,
    };
    plan.validate_shape()?;

    Ok(TxPlanResult {
        requested_base_version: requested_base,
        rebased_from_version: requested_base,
        rebased,
        reason: parsed.reason,
        next_state,
        commitment,
        plan,
        changes,
    })
}

pub fn finalize_eligible_retirements(
    context_id: &str,
    current: &MindState,
    current_state_hash: &str,
    cognitive_tick: u64,
) -> Result<Option<TxPlanResult>, String> {
    let eligible_ids: Vec<String> = current
        .retiring
        .iter()
        .filter(|(id, r)| {
            cognitive_tick >= r.eligible_at_tick
                && !current.protected.contains(*id)
                && current
                    .frames
                    .iter()
                    .any(|f| f.id == **id && f.revision == r.requested_frame_revision)
        })
        .map(|(id, _)| id.clone())
        .collect();
    if eligible_ids.is_empty() {
        return Ok(None);
    }

    let mut next = current.clone();
    let mut mutations = ContextMutationAccumulator::new(current);
    let next_version = current.version + 1;
    if next.mutation_clocks.tracking_started_version.is_none() {
        next.mutation_clocks.tracking_started_version = Some(current.version);
    }
    let mut changes = Vec::new();
    for id in eligible_ids {
        next.retiring.remove(&id);
        next.retired.insert(id.clone());
        mutations.remove(ContextCollection::Retiring, &id);
        mutations.upsert(ContextNodeValue::Retired(id.clone()), None);
        record_lifecycle_mutation(&mut next, &id, next_version);
        changes.push(change(
            "retire-frame-finalized",
            &id,
            Some(format!("tick={cognitive_tick}")),
        ));
    }
    if current.mutation_clocks != next.mutation_clocks {
        mutations.upsert(
            ContextNodeValue::MutationClocks(next.mutation_clocks.clone()),
            None,
        );
    }
    next.version = next_version;
    let emitted = mutations.finish(&next)?;
    let commitment = context_state_commitment(&next)?;
    let plan = ContextMutationPlan {
        context_id: context_id.to_string(),
        expected_revision: current.version,
        next_revision: next.version,
        expected_state_hash: current_state_hash.to_string(),
        next_state_hash: commitment.state_hash().to_string(),
        mutations: emitted,
    };
    plan.validate_shape()?;

    Ok(Some(TxPlanResult {
        requested_base_version: current.version,
        rebased_from_version: current.version,
        rebased: false,
        reason: Some("cognitive-organizing-window-elapsed".to_string()),
        next_state: next,
        commitment,
        plan,
        changes,
    }))
}

fn normalize_transaction_bodies(tx: &mut ParsedTransaction) -> Result<(), String> {
    for operation in &mut tx.operations {
        let items = match operation {
            SExpr::List(items) => items,
            _ => return Err("context operation must be an S-expression List".to_string()),
        };
        let name = atom_at(items, 0, "operation name")?.to_string();
        match name.as_str() {
            "create" => {
                if items.len() < 3 {
                    return Err("create requires at least one BODY: (create ID BODY...)".to_string());
                }
                if items.iter().skip(2).any(is_from_expression) {
                    return Err(
                        "create forbids (from SOURCE...); use (derive ID (from SOURCE...) BODY...)"
                            .to_string(),
                    );
                }
                reject_nested_context_operations(&items[2..])?;
                normalize_body_tail(items, 2);
            }
            "derive" => {
                if items.len() < 4 || !items.get(2).is_some_and(is_from_expression) {
                    return Err(
                        "derive must place (from SOURCE...) right after ID: (derive ID (from SOURCE...) BODY...)"
                            .to_string(),
                    );
                }
                reject_nested_context_operations(&items[3..])?;
                normalize_body_tail(items, 3);
            }
            "revise" => {
                if items.len() < 3 {
                    return Err(
                        "revise requires at least one BODY: (revise ID BODY...) or (revise ID (from SOURCE...) BODY...)"
                            .to_string(),
                    );
                }
                let body_start = if items.get(2).is_some_and(is_from_expression) {
                    if items.len() < 4 {
                        return Err("revise requires a BODY after (from SOURCE...)".to_string());
                    }
                    3
                } else {
                    2
                };
                reject_nested_context_operations(&items[body_start..])?;
                normalize_body_tail(items, body_start);
            }
            _ => {}
        }
    }
    Ok(())
}

fn reject_nested_context_operations(bodies: &[SExpr]) -> Result<(), String> {
    fn nested(expr: &SExpr) -> Option<&str> {
        let SExpr::List(items) = expr else {
            return None;
        };
        if let Some(SExpr::Atom(head)) = items.first() {
            if CORE_PRIMITIVES.contains(&head.as_str()) {
                return Some(head.as_str());
            }
        }
        items.iter().find_map(nested)
    }

    if let Some(op) = bodies.iter().find_map(nested) {
        return Err(format!(
            "Context operation '({op} ...)' is nested inside a BODY and will not execute; move it to context-tx top level"
        ));
    }
    Ok(())
}

fn normalize_body_tail(items: &mut Vec<SExpr>, body_start: usize) {
    if items.len().saturating_sub(body_start) <= 1 {
        return;
    }
    let bodies = items.drain(body_start..).collect::<Vec<_>>();
    let mut list_items = Vec::with_capacity(bodies.len() + 1);
    list_items.push(SExpr::Atom("context-body".to_string()));
    list_items.extend(bodies);
    items.push(SExpr::List(list_items));
}

fn is_from_expression(expression: &SExpr) -> bool {
    matches!(
        expression,
        SExpr::List(items) if matches!(items.first(), Some(SExpr::Atom(head)) if head == "from")
    )
}

fn resolve_transaction_references(
    tx: &mut ParsedTransaction,
    references: &ContextReferences,
) -> Result<(), String> {
    for operation in &mut tx.operations {
        let items = match operation {
            SExpr::List(items) => items,
            _ => return Err("context operation must be an S-expression List".to_string()),
        };
        let name = atom_at(items, 0, "operation name")?.to_string();
        match name.as_str() {
            "derive" => resolve_from_references(
                items.get_mut(2).ok_or("derive is missing (from SOURCE...)")?,
                references,
            )?,
            "revise" if items.len() == 4 => resolve_from_references(
                items.get_mut(2).ok_or("revise is missing (from SOURCE...)")?,
                references,
            )?,
            "retire" | "restore" | "protect" | "unprotect" => {
                for item in items.iter_mut().skip(1) {
                    resolve_reference_atom(item, references)?;
                }
            }
            "relate" | "unrelate" => {
                for index in [1, 3] {
                    let item = items.get_mut(index).ok_or_else(|| {
                        format!("{name} requires SUBJECT RELATION OBJECT")
                    })?;
                    resolve_reference_atom(item, references)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn resolve_from_references(
    expression: &mut SExpr,
    references: &ContextReferences,
) -> Result<(), String> {
    let items = match expression {
        SExpr::List(items) => items,
        _ => return Err("from must be an S-expression List".to_string()),
    };
    expect_head(items, "from")?;
    for item in items.iter_mut().skip(1) {
        resolve_reference_atom(item, references)?;
    }
    Ok(())
}

fn resolve_reference_atom(
    expression: &mut SExpr,
    references: &ContextReferences,
) -> Result<(), String> {
    let SExpr::Atom(reference) = expression else {
        return Err("Context reference must be an Atom".to_string());
    };
    *reference = references.resolve(reference)?;
    Ok(())
}

fn rebase_stale_context_transaction(
    current: &MindState,
    transaction: &mut ParsedTransaction,
) -> Result<(), String> {
    let requested_base = transaction.base_version;
    if requested_base > current.version {
        return Err(format!(
            "Context transaction is based on future version {requested_base}; current Mind version is {}",
            current.version
        ));
    }
    if requested_base == current.version {
        return Ok(());
    }
    if current.mutation_clocks.global_barrier_version > requested_base {
        return Err(format!(
            "Context global-barrier conflict: Mind changed at version {} after requested base {requested_base}; reread Context and merge",
            current.mutation_clocks.global_barrier_version
        ));
    }

    let mut frames_created = BTreeSet::new();
    let mut checkpoints_created = BTreeSet::new();
    for operation in &transaction.operations {
        let items = as_list(operation, "context operation")?;
        let name = atom_at(items, 0, "operation name")?;
        match name {
            "create" => {
                let id = atom_at(items, 1, "frame id")?;
                if current.frames.iter().any(|frame| frame.id == id) {
                    return Err(format!(
                        "Frame MVCC conflict: '{id}' already exists at Mind version {}",
                        current.version
                    ));
                }
                frames_created.insert(id.to_string());
            }
            "derive" => {
                let id = atom_at(items, 1, "frame id")?;
                if current.frames.iter().any(|frame| frame.id == id) {
                    return Err(format!(
                        "Frame MVCC conflict: '{id}' already exists at Mind version {}",
                        current.version
                    ));
                }
                let sources = parse_sources(items.get(2).ok_or("derive is missing from")?)?;
                for source in &sources {
                    ensure_frame_read_is_current(current, source, requested_base, &frames_created)?;
                }
                frames_created.insert(id.to_string());
            }
            "revise" => {
                let id = atom_at(items, 1, "frame id")?;
                ensure_frame_write_is_current(current, id, requested_base, &frames_created)?;
                if items.len() == 4 {
                    let sources = parse_sources(items.get(2).ok_or("revise is missing from")?)?;
                    for source in &sources {
                        ensure_frame_read_is_current(
                            current,
                            source,
                            requested_base,
                            &frames_created,
                        )?;
                    }
                }
            }
            "retire" => {
                require_min_len(items, 2, "(retire ID...)")?;
                for item in items.iter().skip(1) {
                    let id = validated_id(as_atom(item, "retire target")?)?;
                    ensure_lifecycle_write_is_current(current, id, requested_base, &frames_created)?;
                    ensure_frame_read_is_current(current, id, requested_base, &frames_created)?;
                }
            }
            "restore" | "protect" | "unprotect" => {
                require_min_len(items, 2, "lifecycle operation")?;
                for item in items.iter().skip(1) {
                    let id = validated_id(as_atom(item, "lifecycle target")?)?;
                    ensure_lifecycle_write_is_current(current, id, requested_base, &frames_created)?;
                }
            }
            "place" => {
                require_len(items, 3, "(place FRAME first|last|(before FRAME)|(after FRAME))")?;
                ensure_tracking_covers(current, requested_base, "Frame order")?;
                if current.mutation_clocks.frame_order_version > requested_base {
                    return Err(format!(
                        "Frame order MVCC conflict: order changed at version {} after requested base {requested_base}",
                        current.mutation_clocks.frame_order_version
                    ));
                }
                let id = validated_id(atom_at(items, 1, "frame id")?)?;
                ensure_frame_read_is_current(current, id, requested_base, &frames_created)?;
                if let SExpr::List(position) = &items[2] {
                    if position.len() == 2 {
                        let anchor = validated_id(atom_at(position, 1, "place anchor")?)?;
                        ensure_frame_read_is_current(
                            current,
                            anchor,
                            requested_base,
                            &frames_created,
                        )?;
                    }
                }
            }
            "relate" | "unrelate" => {
                require_len(
                    items,
                    4,
                    "(relate SUBJECT RELATION OBJECT) / (unrelate SUBJECT RELATION OBJECT)",
                )?;
                let subject = validated_id(atom_at(items, 1, "relation subject")?)?;
                let relation = validated_id(atom_at(items, 2, "relation name")?)?;
                let object = validated_id(atom_at(items, 3, "relation object")?)?;
                ensure_frame_read_is_current(current, subject, requested_base, &frames_created)?;
                ensure_frame_read_is_current(current, object, requested_base, &frames_created)?;
                ensure_tracking_covers(current, requested_base, "Relation")?;
                let key = relation_logical_id(subject, relation, object);
                if current
                    .mutation_clocks
                    .relation_versions
                    .get(&key)
                    .is_some_and(|version| *version > requested_base)
                {
                    return Err(format!(
                        "Relation MVCC conflict: '{subject} {relation} {object}' changed after requested base {requested_base}"
                    ));
                }
            }
            "checkpoint" => {
                require_len(items, 2, "(checkpoint ID)")?;
                let id = validated_id(atom_at(items, 1, "checkpoint id")?)?;
                ensure_tracking_covers(current, requested_base, "Checkpoint")?;
                if current
                    .mutation_clocks
                    .checkpoint_versions
                    .get(id)
                    .is_some_and(|version| *version > requested_base)
                {
                    return Err(format!(
                        "Checkpoint MVCC conflict: '{id}' changed after requested base {requested_base}"
                    ));
                }
                if current.checkpoints.iter().any(|c| c.id == id) {
                    return Err(format!(
                        "Checkpoint MVCC conflict: '{id}' already exists at version {}",
                        current.version
                    ));
                }
                checkpoints_created.insert(id.to_string());
            }
            "drop-checkpoint" => {
                require_min_len(items, 2, "(drop-checkpoint ID...)")?;
                ensure_tracking_covers(current, requested_base, "Checkpoint")?;
                for item in items.iter().skip(1) {
                    let id = validated_id(as_atom(item, "checkpoint id")?)?;
                    if checkpoints_created.contains(id) {
                        continue;
                    }
                    if current
                        .mutation_clocks
                        .checkpoint_versions
                        .get(id)
                        .is_some_and(|version| *version > requested_base)
                    {
                        return Err(format!(
                            "Checkpoint MVCC conflict: '{id}' changed after requested base {requested_base}"
                        ));
                    }
                }
            }
            "rollback" => {
                return Err(format!(
                    "Context global-barrier conflict: rollback cannot be rebased from version {requested_base} onto {}; reread Context",
                    current.version
                ));
            }
            other => return Err(format!("unknown Context primitive '{other}'")),
        }
    }
    transaction.base_version = current.version;
    Ok(())
}

fn ensure_tracking_covers(
    current: &MindState,
    requested_base: u64,
    boundary: &str,
) -> Result<(), String> {
    let Some(started) = current.mutation_clocks.tracking_started_version else {
        return Err(format!(
            "{boundary} MVCC history unavailable; retry from current Mind version {}",
            current.version
        ));
    };
    if requested_base < started {
        return Err(format!(
            "{boundary} MVCC history starts at version {started}, after requested base {requested_base}"
        ));
    }
    if current.mutation_clocks.global_barrier_version > requested_base {
        return Err(format!(
            "Context global-barrier conflict at version {} after requested base {requested_base}",
            current.mutation_clocks.global_barrier_version
        ));
    }
    Ok(())
}

fn ensure_lifecycle_write_is_current(
    current: &MindState,
    id: &str,
    requested_base: u64,
    frames_created: &BTreeSet<String>,
) -> Result<(), String> {
    if frames_created.contains(id) {
        return Ok(());
    }
    ensure_tracking_covers(current, requested_base, "Context lifecycle")?;
    if current
        .mutation_clocks
        .lifecycle_versions
        .get(id)
        .is_some_and(|version| *version > requested_base)
    {
        return Err(format!(
            "Context lifecycle MVCC conflict: '{id}' changed at version {} after requested base {requested_base}",
            current.mutation_clocks.lifecycle_versions[id]
        ));
    }
    Ok(())
}

fn ensure_frame_read_is_current(
    current: &MindState,
    id: &str,
    requested_base: u64,
    frames_created: &BTreeSet<String>,
) -> Result<(), String> {
    if frames_created.contains(id) {
        return Ok(());
    }
    let Some(frame) = current.frames.iter().find(|frame| frame.id == id) else {
        return Ok(());
    };
    if frame.created_version > requested_base || frame.updated_version > requested_base {
        return Err(format!(
            "Frame MVCC conflict: source Frame '{id}' changed to r{} at version {} after requested base {requested_base}",
            frame.revision, frame.updated_version
        ));
    }
    Ok(())
}

fn ensure_frame_write_is_current(
    current: &MindState,
    id: &str,
    requested_base: u64,
    frames_created: &BTreeSet<String>,
) -> Result<(), String> {
    if frames_created.contains(id) {
        return Ok(());
    }
    let frame = current
        .frames
        .iter()
        .find(|frame| frame.id == id)
        .ok_or_else(|| format!("Frame MVCC conflict: revise target '{id}' no longer exists"))?;
    if frame.created_version > requested_base || frame.updated_version > requested_base {
        return Err(format!(
            "Frame MVCC conflict: target Frame '{id}' changed to r{} at version {} after requested base {requested_base}",
            frame.revision, frame.updated_version
        ));
    }
    if current
        .retiring
        .get(id)
        .is_some_and(|r| r.generation > requested_base)
    {
        return Err(format!(
            "Frame MVCC conflict: target Frame '{id}' entered retiring state after requested base {requested_base}"
        ));
    }
    Ok(())
}

fn apply_parsed_transaction(
    current: &MindState,
    tx: &ParsedTransaction,
    observation_ids: &HashSet<String>,
    retirement_policy: FrameRetirementPolicy,
) -> Result<(MindState, Vec<ContextChange>, Vec<ContextStateMutation>), String> {
    if current.version != tx.base_version {
        return Err(format!(
            "Context version conflict: transaction base {} != current version {}",
            tx.base_version, current.version
        ));
    }

    let mut next = current.clone();
    let mut mutations = ContextMutationAccumulator::new(current);
    let next_version = current.version + 1;
    if next.mutation_clocks.tracking_started_version.is_none() {
        next.mutation_clocks.tracking_started_version = Some(current.version);
    }
    let mut changes = Vec::new();

    for operation in &tx.operations {
        let op = as_list(operation, "context operation")?;
        let name = atom_at(op, 0, "operation name")?;
        match name {
            "create" => {
                require_len(op, 3, "(create ID BODY)")?;
                let id = validated_id(atom_at(op, 1, "frame id")?)?;
                ensure_unknown(&next, observation_ids, id)?;
                let body = canonical_body(&op[2])?;
                next.frames.push(ContextFrame {
                    id: id.to_string(),
                    body,
                    sources: Vec::new(),
                    provenance: FrameIdentityProvenance {
                        state: FrameProvenanceState::Unattributed,
                        ..Default::default()
                    },
                    revision: 1,
                    created_version: next_version,
                    updated_version: next_version,
                });
                let order = next.frames.len() - 1;
                mutations.upsert_ordered(
                    ContextNodeValue::Frame(next.frames[order].clone()),
                    order,
                )?;
                next.mutation_clocks.frame_order_version = next_version;
                changes.push(change("create", id, None));
            }
            "derive" => {
                require_len(op, 4, "(derive ID (from SOURCE...) BODY)")?;
                let id = validated_id(atom_at(op, 1, "frame id")?)?;
                ensure_unknown(&next, observation_ids, id)?;
                let sources = parse_sources(&op[2])?;
                ensure_sources_exist(&next, observation_ids, &sources)?;
                let body = canonical_body(&op[3])?;
                next.frames.push(ContextFrame {
                    id: id.to_string(),
                    body,
                    sources: sources.clone(),
                    provenance: FrameIdentityProvenance {
                        state: FrameProvenanceState::Attributed,
                        ..Default::default()
                    },
                    revision: 1,
                    created_version: next_version,
                    updated_version: next_version,
                });
                let order = next.frames.len() - 1;
                mutations.upsert_ordered(
                    ContextNodeValue::Frame(next.frames[order].clone()),
                    order,
                )?;
                next.mutation_clocks.frame_order_version = next_version;
                changes.push(change("derive", id, Some(sources.join(","))));
            }
            "revise" => {
                if op.len() != 3 && op.len() != 4 {
                    return Err(
                        "expected (revise ID BODY) or (revise ID (from SOURCE...) BODY)".to_string(),
                    );
                }
                let id = validated_id(atom_at(op, 1, "frame id")?)?;
                if next.retired.contains(id) {
                    return Err(format!("frame '{id}' is retired; restore it before revising"));
                }
                let cancelled_retirement = next.retiring.remove(id).is_some();
                let (sources, body_expr) = if op.len() == 4 {
                    let sources = parse_sources(&op[2])?;
                    ensure_sources_exist(&next, observation_ids, &sources)?;
                    (Some(sources), &op[3])
                } else {
                    (None, &op[2])
                };
                let body = canonical_body(body_expr)?;
                let frame_index = next
                    .frames
                    .iter()
                    .position(|frame| frame.id == id)
                    .ok_or_else(|| format!("revise target '{id}' is not an existing frame"))?;
                let frame = &mut next.frames[frame_index];
                frame.body = body;
                if let Some(sources) = sources {
                    frame.sources = sources;
                    frame.provenance.state = FrameProvenanceState::Attributed;
                }
                frame.revision += 1;
                frame.updated_version = next_version;
                let frame_revision = frame.revision;
                mutations.upsert_ordered(
                    ContextNodeValue::Frame(next.frames[frame_index].clone()),
                    frame_index,
                )?;
                if cancelled_retirement {
                    mutations.remove(ContextCollection::Retiring, id);
                    record_lifecycle_mutation(&mut next, id, next_version);
                }
                changes.push(change(
                    "revise",
                    id,
                    Some(if cancelled_retirement {
                        format!("r{frame_revision};retirement-cancelled")
                    } else {
                        format!("r{frame_revision}")
                    }),
                ));
            }
            "retire" => {
                let reason = tx
                    .reason
                    .as_ref()
                    .ok_or("retire requires transaction-level (reason \"...\")")?;
                require_min_len(op, 2, "(retire ID...)")?;
                for item in op.iter().skip(1) {
                    let id = validated_id(as_atom(item, "retire target")?)?;
                    ensure_known(&next, observation_ids, id)?;
                    if next.protected.contains(id) {
                        return Err(format!("'{id}' is protected; unprotect it before retiring"));
                    }
                    let is_frame = next.frames.iter().any(|frame| frame.id == id);
                    if retirement_policy.staged && retirement_policy.cooling_ticks > 0 && is_frame {
                        if next.retired.contains(id) {
                            return Err(format!("frame '{id}' is already retired"));
                        }
                        if let Some(existing) = next.retiring.get(id) {
                            changes.push(change(
                                "retire-frame-existing",
                                id,
                                Some(format!("eligible-at-tick={}", existing.eligible_at_tick)),
                            ));
                            continue;
                        }
                        let frame = next
                            .frames
                            .iter()
                            .find(|frame| frame.id == id)
                            .ok_or_else(|| format!("frame '{id}' does not exist"))?;
                        let eligible_at_tick = retirement_policy
                            .cognitive_tick
                            .saturating_add(retirement_policy.cooling_ticks);
                        let retirement = FrameRetirement {
                            frame_id: id.to_string(),
                            requested_frame_revision: frame.revision,
                            requested_mind_version: current.version,
                            requested_at_tick: retirement_policy.cognitive_tick,
                            eligible_at_tick,
                            generation: next_version,
                            reason: reason.clone(),
                        };
                        next.retiring.insert(id.to_string(), retirement.clone());
                        mutations.upsert(ContextNodeValue::Retiring(retirement), None);
                        record_lifecycle_mutation(&mut next, id, next_version);
                        changes.push(change(
                            "retire-frame-requested",
                            id,
                            Some(format!("eligible-at-tick={eligible_at_tick}")),
                        ));
                    } else {
                        if next.retired.insert(id.to_string()) {
                            mutations.upsert(ContextNodeValue::Retired(id.to_string()), None);
                            record_lifecycle_mutation(&mut next, id, next_version);
                        }
                        changes.push(change("retire", id, Some(reason.clone())));
                    }
                }
            }
            "restore" => {
                require_min_len(op, 2, "(restore ID...)")?;
                for item in op.iter().skip(1) {
                    let id = validated_id(as_atom(item, "restore target")?)?;
                    ensure_known(&next, observation_ids, id)?;
                    if next.retiring.remove(id).is_some() {
                        mutations.remove(ContextCollection::Retiring, id);
                        record_lifecycle_mutation(&mut next, id, next_version);
                        changes.push(change("restore", id, Some("retirement-cancelled".into())));
                        continue;
                    }
                    if !next.retired.remove(id) {
                        return Err(format!("'{id}' is not currently retired"));
                    }
                    mutations.remove(ContextCollection::Retired, id);
                    record_lifecycle_mutation(&mut next, id, next_version);
                    changes.push(change("restore", id, None));
                }
            }
            "protect" => {
                require_min_len(op, 2, "(protect ID...)")?;
                for item in op.iter().skip(1) {
                    let id = validated_id(as_atom(item, "protect target")?)?;
                    ensure_known(&next, observation_ids, id)?;
                    let retirement_cancelled = next.retiring.remove(id).is_some();
                    let added = next.protected.insert(id.to_string());
                    if retirement_cancelled {
                        mutations.remove(ContextCollection::Retiring, id);
                    }
                    if added {
                        mutations.upsert(ContextNodeValue::Protected(id.to_string()), None);
                    }
                    if retirement_cancelled || added {
                        record_lifecycle_mutation(&mut next, id, next_version);
                    }
                    changes.push(change("protect", id, tx.reason.clone()));
                }
            }
            "unprotect" => {
                if tx.reason.is_none() {
                    return Err("unprotect requires transaction-level (reason \"...\")".to_string());
                }
                require_min_len(op, 2, "(unprotect ID...)")?;
                for item in op.iter().skip(1) {
                    let id = validated_id(as_atom(item, "unprotect target")?)?;
                    ensure_known(&next, observation_ids, id)?;
                    if !next.protected.remove(id) {
                        return Err(format!("'{id}' is not currently protected"));
                    }
                    mutations.remove(ContextCollection::Protected, id);
                    record_lifecycle_mutation(&mut next, id, next_version);
                    changes.push(change("unprotect", id, tx.reason.clone()));
                }
            }
            "place" => {
                require_len(op, 3, "(place FRAME first|last|(before FRAME)|(after FRAME))")?;
                let id = validated_id(atom_at(op, 1, "frame id")?)?;
                place_frame(&mut next, id, &op[2])?;
                mutations.set_order(
                    ContextCollection::Frame,
                    next.frames.iter().map(|f| f.id.clone()).collect(),
                );
                next.mutation_clocks.frame_order_version = next_version;
                changes.push(change("place", id, Some(op[2].to_string())));
            }
            "relate" | "unrelate" => {
                require_len(
                    op,
                    4,
                    "(relate SUBJECT RELATION OBJECT) / (unrelate SUBJECT RELATION OBJECT)",
                )?;
                if name == "unrelate" && tx.reason.is_none() {
                    return Err("unrelate requires transaction-level (reason \"...\")".to_string());
                }
                let subject = validated_id(atom_at(op, 1, "relation subject")?)?;
                let relation = validated_id(atom_at(op, 2, "relation name")?)?;
                let object = validated_id(atom_at(op, 3, "relation object")?)?;
                let relation_id = relation_logical_id(subject, relation, object);
                ensure_known(&next, observation_ids, subject)?;
                ensure_known(&next, observation_ids, object)?;
                let existing = next.relations.iter().position(|candidate| {
                    candidate.subject == subject
                        && candidate.relation == relation
                        && candidate.object == object
                });
                if name == "relate" {
                    if existing.is_some() {
                        return Err(format!("relation '{subject} {relation} {object}' already exists"));
                    }
                    let rel = ContextRelation {
                        subject: subject.to_string(),
                        relation: relation.to_string(),
                        object: object.to_string(),
                        created_version: next_version,
                    };
                    next.relations.push(rel.clone());
                    mutations.upsert_ordered(
                        ContextNodeValue::Relation(rel),
                        next.relations.len() - 1,
                    )?;
                } else if let Some(index) = existing {
                    next.relations.remove(index);
                    mutations.remove(ContextCollection::Relation, &relation_id);
                } else {
                    return Err(format!(
                        "relation '{subject} {relation} {object}' does not exist"
                    ));
                }
                mutations.set_order(
                    ContextCollection::Relation,
                    next.relations
                        .iter()
                        .map(|r| relation_logical_id(&r.subject, &r.relation, &r.object))
                        .collect(),
                );
                next.mutation_clocks
                    .relation_versions
                    .insert(relation_id, next_version);
                changes.push(change(name, subject, Some(format!("{relation} {object}"))));
            }
            "checkpoint" => {
                require_len(op, 2, "(checkpoint ID)")?;
                let id = validated_id(atom_at(op, 1, "checkpoint id")?)?;
                if next.checkpoints.iter().any(|c| c.id == id)
                    || next.frames.iter().any(|f| f.id == id)
                    || observation_ids.contains(id)
                {
                    return Err(format!("Checkpoint ID '{id}' already exists"));
                }
                let cp = MindCheckpoint {
                    id: id.to_string(),
                    frames: next.frames.clone(),
                    relations: next.relations.clone(),
                    retired: next.retired.clone(),
                    retiring: next.retiring.clone(),
                    protected: next.protected.clone(),
                    created_version: next_version,
                };
                next.checkpoints.push(cp.clone());
                mutations.upsert_ordered(
                    ContextNodeValue::Checkpoint(cp),
                    next.checkpoints.len() - 1,
                )?;
                next.mutation_clocks
                    .checkpoint_versions
                    .insert(id.to_string(), next_version);
                changes.push(change("checkpoint", id, Some(format!("frames={}", next.frames.len()))));
            }
            "rollback" => {
                require_len(op, 2, "(rollback CHECKPOINT_ID)")?;
                let reason = tx
                    .reason
                    .as_ref()
                    .ok_or("rollback requires transaction-level (reason \"...\")")?;
                let id = validated_id(atom_at(op, 1, "checkpoint id")?)?;
                let checkpoint = next
                    .checkpoints
                    .iter()
                    .find(|c| c.id == id)
                    .cloned()
                    .ok_or_else(|| format!("checkpoint '{id}' does not exist"))?;
                next.frames = checkpoint.frames;
                next.relations = checkpoint.relations;
                next.retired = checkpoint.retired;
                next.retiring = checkpoint.retiring;
                next.protected = checkpoint.protected;
                next.mutation_clocks.global_barrier_version = next_version;
                mutations.mark_broad_replace();
                changes.push(change("rollback", id, Some(reason.clone())));
            }
            "drop-checkpoint" => {
                let reason = tx
                    .reason
                    .as_ref()
                    .ok_or("drop-checkpoint requires transaction-level (reason \"...\")")?;
                require_min_len(op, 2, "(drop-checkpoint ID...)")?;
                for item in op.iter().skip(1) {
                    let id = validated_id(as_atom(item, "checkpoint id")?)?;
                    let index = next
                        .checkpoints
                        .iter()
                        .position(|c| c.id == id)
                        .ok_or_else(|| format!("checkpoint '{id}' does not exist"))?;
                    next.checkpoints.remove(index);
                    mutations.remove(ContextCollection::Checkpoint, id);
                    next.mutation_clocks
                        .checkpoint_versions
                        .insert(id.to_string(), next_version);
                    changes.push(change("drop-checkpoint", id, Some(reason.clone())));
                }
                mutations.set_order(
                    ContextCollection::Checkpoint,
                    next.checkpoints.iter().map(|c| c.id.clone()).collect(),
                );
            }
            other => {
                return Err(format!("unknown Context primitive '{other}'"));
            }
        }
    }

    // Immediate supersedes promotion for retiring frames when a successor explicitly supersedes it.
    if retirement_policy.staged {
        let retiring_ids: Vec<String> = next.retiring.keys().cloned().collect();
        for target in retiring_ids {
            let successor_id = next.relations.iter().find_map(|rel| {
                (rel.relation == "supersedes" && rel.object == target).then(|| {
                    next.frames.iter().find_map(|f| {
                        (f.id == rel.subject
                            && f.sources.iter().any(|s| s == &target)
                            && !next.retired.contains(&f.id))
                        .then(|| f.id.clone())
                    })
                })?
            });
            if let Some(successor_id) = successor_id {
                next.retiring.remove(&target);
                next.retired.insert(target.clone());
                mutations.remove(ContextCollection::Retiring, &target);
                mutations.upsert(ContextNodeValue::Retired(target.clone()), None);
                record_lifecycle_mutation(&mut next, &target, next_version);
                changes.push(change(
                    "retire-frame-finalized",
                    &target,
                    Some(format!("successor={successor_id}")),
                ));
            }
        }
    }

    if current.mutation_clocks != next.mutation_clocks {
        mutations.upsert(
            ContextNodeValue::MutationClocks(next.mutation_clocks.clone()),
            None,
        );
    }
    next.version = next_version;
    let emitted = mutations.finish(&next)?;
    Ok((next, changes, emitted))
}

struct ContextMutationAccumulator<'a> {
    baseline: &'a MindState,
    writes: BTreeMap<(ContextCollection, String), ContextStateMutation>,
    orders: BTreeMap<ContextCollection, Vec<String>>,
    broad_replace: bool,
}

impl<'a> ContextMutationAccumulator<'a> {
    fn new(baseline: &'a MindState) -> Self {
        Self {
            baseline,
            writes: BTreeMap::new(),
            orders: BTreeMap::new(),
            broad_replace: false,
        }
    }

    fn upsert(&mut self, value: ContextNodeValue, order: Option<u64>) {
        let key = (value.collection(), value.logical_id());
        self.writes
            .insert(key, ContextStateMutation::Upsert { value, order });
    }

    fn upsert_ordered(&mut self, value: ContextNodeValue, order: usize) -> Result<(), String> {
        let collection = value.collection();
        let ord = u64::try_from(order).map_err(|_| format!("{} order overflow", collection.as_str()))?;
        self.upsert(value, Some(ord));
        Ok(())
    }

    fn remove(&mut self, collection: ContextCollection, logical_id: impl Into<String>) {
        let logical_id = logical_id.into();
        let key = (collection, logical_id.clone());
        if baseline_contains(self.baseline, collection, &logical_id) {
            self.writes.insert(
                key,
                ContextStateMutation::Remove {
                    collection,
                    logical_id,
                },
            );
        } else {
            self.writes.remove(&key);
        }
    }

    fn set_order(&mut self, collection: ContextCollection, logical_ids: Vec<String>) {
        if baseline_order(self.baseline, collection).as_deref() == Some(logical_ids.as_slice()) {
            self.orders.remove(&collection);
        } else {
            self.orders.insert(collection, logical_ids);
        }
    }

    fn mark_broad_replace(&mut self) {
        self.broad_replace = true;
    }

    fn finish(self, next: &MindState) -> Result<Vec<ContextStateMutation>, String> {
        if self.broad_replace {
            return Ok(vec![ContextStateMutation::ReplaceMind {
                state: next.clone(),
            }]);
        }
        let mut mutations: Vec<ContextStateMutation> = self.writes.into_values().collect();
        mutations.extend(self.orders.into_iter().map(|(collection, logical_ids)| {
            ContextStateMutation::SetOrder {
                collection,
                logical_ids,
            }
        }));
        Ok(mutations)
    }
}

fn baseline_contains(state: &MindState, collection: ContextCollection, logical_id: &str) -> bool {
    match collection {
        ContextCollection::Frame => state.frames.iter().any(|f| f.id == logical_id),
        ContextCollection::Relation => state
            .relations
            .iter()
            .any(|r| relation_logical_id(&r.subject, &r.relation, &r.object) == logical_id),
        ContextCollection::Retired => state.retired.contains(logical_id),
        ContextCollection::Retiring => state.retiring.contains_key(logical_id),
        ContextCollection::Protected => state.protected.contains(logical_id),
        ContextCollection::Checkpoint => state.checkpoints.iter().any(|c| c.id == logical_id),
        ContextCollection::MutationClocks => logical_id == "mutation-clocks",
    }
}

fn baseline_order(state: &MindState, collection: ContextCollection) -> Option<Vec<String>> {
    match collection {
        ContextCollection::Frame => Some(state.frames.iter().map(|f| f.id.clone()).collect()),
        ContextCollection::Relation => Some(
            state
                .relations
                .iter()
                .map(|r| relation_logical_id(&r.subject, &r.relation, &r.object))
                .collect(),
        ),
        ContextCollection::Checkpoint => {
            Some(state.checkpoints.iter().map(|c| c.id.clone()).collect())
        }
        _ => None,
    }
}

fn record_lifecycle_mutation(state: &mut MindState, id: &str, version: u64) {
    state
        .mutation_clocks
        .lifecycle_versions
        .insert(id.to_string(), version);
}

fn canonical_body(expr: &SExpr) -> Result<String, String> {
    let body = expr.to_string();
    parse(&body).map_err(|error| format!("frame body failed round-trip parse: {error}"))?;
    Ok(body)
}

fn parse_sources(expr: &SExpr) -> Result<Vec<String>, String> {
    let list = as_list(expr, "from")?;
    expect_head(list, "from")?;
    if list.len() < 2 {
        return Err("(from ...) requires at least one source ID".to_string());
    }
    list.iter()
        .skip(1)
        .map(|item| validated_id(as_atom(item, "source id")?).map(ToOwned::to_owned))
        .collect()
}

fn ensure_sources_exist(
    state: &MindState,
    observation_ids: &HashSet<String>,
    sources: &[String],
) -> Result<(), String> {
    for source in sources {
        ensure_known(state, observation_ids, source)?;
    }
    Ok(())
}

fn ensure_known(
    state: &MindState,
    observation_ids: &HashSet<String>,
    id: &str,
) -> Result<(), String> {
    if state.frames.iter().any(|frame| frame.id == id) || observation_ids.contains(id) {
        Ok(())
    } else {
        Err(format!("Context reference '{id}' does not exist"))
    }
}

fn ensure_unknown(
    state: &MindState,
    observation_ids: &HashSet<String>,
    id: &str,
) -> Result<(), String> {
    if state.frames.iter().any(|frame| frame.id == id)
        || state.checkpoints.iter().any(|cp| cp.id == id)
        || observation_ids.contains(id)
    {
        Err(format!(
            "Context ID '{id}' already exists and cannot be created again"
        ))
    } else {
        Ok(())
    }
}

pub(crate) fn validated_id(id: &str) -> Result<&str, String> {
    if id.is_empty() || id.len() > 512 {
        return Err("Context ID length must be between 1 and 512 bytes".to_string());
    }
    if !id
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | ':' | '.'))
    {
        return Err(format!(
            "Context ID '{id}' contains invalid characters; allowed: ASCII alphanumeric, '-', '_', ':', '.'"
        ));
    }
    Ok(id)
}

fn change(operation: &str, target: &str, detail: Option<String>) -> ContextChange {
    ContextChange {
        operation: operation.to_string(),
        target: target.to_string(),
        detail,
    }
}

fn as_list<'a>(expr: &'a SExpr, label: &str) -> Result<&'a [SExpr], String> {
    match expr {
        SExpr::List(items) => Ok(items),
        _ => Err(format!("{label} must be an SExpr List")),
    }
}

fn as_atom<'a>(expr: &'a SExpr, label: &str) -> Result<&'a str, String> {
    match expr {
        SExpr::Atom(value) => Ok(value),
        _ => Err(format!("{label} must be an Atom")),
    }
}

fn atom_at<'a>(items: &'a [SExpr], index: usize, label: &str) -> Result<&'a str, String> {
    items
        .get(index)
        .ok_or_else(|| format!("missing {label}"))
        .and_then(|item| as_atom(item, label))
}

fn expect_head(items: &[SExpr], expected: &str) -> Result<(), String> {
    let actual = atom_at(items, 0, "list head")?;
    if actual == expected {
        Ok(())
    } else {
        Err(format!("expected '{expected}', got '{actual}'"))
    }
}

fn require_len(items: &[SExpr], expected: usize, usage: &str) -> Result<(), String> {
    if items.len() == expected {
        Ok(())
    } else {
        Err(format!("invalid form; expected {usage}"))
    }
}

fn require_min_len(items: &[SExpr], expected: usize, usage: &str) -> Result<(), String> {
    if items.len() >= expected {
        Ok(())
    } else {
        Err(format!("invalid form; expected {usage}"))
    }
}
