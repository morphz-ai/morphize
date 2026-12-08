use crate::context_state::MindState;
use crate::model::{
    ContextPressure, ContextReferences, ContextViewManifest, ObservationRecord, PressureLevel,
    ProjectOptions, ProjectedContext,
};
use crate::sexpr::{parse, SExpr};
use std::collections::{BTreeSet, HashSet};

pub const CRITICAL_MAINTENANCE_PREVIEW_CHARS: usize = 768;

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

pub fn estimate_text_tokens(text: &str) -> usize {
    let mut units = 0usize;
    for ch in text.chars() {
        units = units.saturating_add(if ch.is_ascii() { 1 } else { 4 });
    }
    units.div_ceil(4)
}

pub fn place_frame(state: &mut MindState, id: &str, position: &SExpr) -> Result<(), String> {
    let index = state
        .frames
        .iter()
        .position(|frame| frame.id == id)
        .ok_or_else(|| format!("place target '{id}' is not an existing frame"))?;
    let frame = state.frames.remove(index);

    match position {
        SExpr::Atom(value) if value == "first" => state.frames.insert(0, frame),
        SExpr::Atom(value) if value == "last" => state.frames.push(frame),
        SExpr::List(items) if items.len() == 2 => {
            let relation = match &items[0] {
                SExpr::Atom(v) => v.as_str(),
                _ => return Err("place relation must be an Atom".to_string()),
            };
            let anchor = match &items[1] {
                SExpr::Atom(v) => v.as_str(),
                _ => return Err("place anchor must be an Atom".to_string()),
            };
            let anchor_index = state
                .frames
                .iter()
                .position(|candidate| candidate.id == anchor)
                .ok_or_else(|| format!("place anchor frame '{anchor}' does not exist"))?;
            match relation {
                "before" => state.frames.insert(anchor_index, frame),
                "after" => state.frames.insert(anchor_index + 1, frame),
                _ => return Err("place relation supports only before or after".to_string()),
            }
        }
        _ => {
            return Err(
                "place position supports only first, last, (before ID), or (after ID)".to_string(),
            )
        }
    }
    Ok(())
}

pub fn truncate_chars_preview(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{prefix} ... [truncated; use recall]")
}

fn build_event_expr(obs: &ObservationRecord, is_current_pointer: bool, body_override: Option<String>) -> SExpr {
    let ref_alias = obs.ref_alias();
    if is_current_pointer {
        let mut fields = vec![
            pair("ref", atom(&ref_alias)),
            pair("turn", atom(obs.turn)),
            pair("kind", atom(obs.kind.as_str())),
            pair("status", atom("current-turn-below")),
        ];
        if let Some(tool) = &obs.tool_name {
            fields.push(pair("tool", atom(tool)));
        }
        return list("event", fields);
    }

    let mut fields = vec![
        pair("ref", atom(&ref_alias)),
        pair("turn", atom(obs.turn)),
        pair("kind", atom(obs.kind.as_str())),
    ];
    if let Some(tool) = &obs.tool_name {
        fields.push(pair("tool", atom(tool)));
    }
    let body_text = body_override.unwrap_or_else(|| obs.body.clone());
    fields.push(pair("body", atom(body_text)));
    list("event", fields)
}

fn build_mind_expr(
    state: &MindState,
    references: &ContextReferences,
) -> (SExpr, BTreeSet<String>, BTreeSet<String>) {
    let mut frame_exprs = Vec::new();
    let mut resident_frame_ids = BTreeSet::new();
    let mut retired_frame_ids = BTreeSet::new();

    for frame in &state.frames {
        if state.retired.contains(&frame.id) {
            retired_frame_ids.insert(frame.id.clone());
            continue;
        }
        resident_frame_ids.insert(frame.id.clone());
        let sources: Vec<SExpr> = frame
            .sources
            .iter()
            .map(|src| atom(references.display(src)))
            .collect();
        let body_expr = parse(&frame.body).unwrap_or_else(|_| atom(&frame.body));
        let mut fields = vec![
            pair("id", atom(&frame.id)),
            pair("rev", atom(frame.revision)),
        ];
        if !sources.is_empty() {
            fields.push(list("sources", sources));
        }
        if state.protected.contains(&frame.id) {
            fields.push(pair("protected", atom("true")));
        }
        if let Some(ret) = state.retiring.get(&frame.id) {
            fields.push(list(
                "retiring",
                vec![
                    pair("eligible-at-tick", atom(ret.eligible_at_tick)),
                    pair("reason", atom(&ret.reason)),
                ],
            ));
        }
        fields.push(pair("body", body_expr));
        frame_exprs.push(list("frame", fields));
    }

    let relation_exprs: Vec<SExpr> = state
        .relations
        .iter()
        .map(|rel| {
            list(
                "edge",
                vec![
                    atom(references.display(&rel.subject)),
                    atom(&rel.relation),
                    atom(references.display(&rel.object)),
                ],
            )
        })
        .collect();

    let protected_exprs: Vec<SExpr> = state.protected.iter().map(|id| atom(id)).collect();
    let checkpoint_exprs: Vec<SExpr> = state
        .checkpoints
        .iter()
        .map(|cp| {
            list(
                "checkpoint",
                vec![
                    pair("id", atom(&cp.id)),
                    pair("created-version", atom(cp.created_version)),
                    pair("frames", atom(cp.frames.len())),
                ],
            )
        })
        .collect();

    let mut mind_sections = vec![list("frames", frame_exprs)];
    if !relation_exprs.is_empty() {
        mind_sections.push(list("relations", relation_exprs));
    }
    if !protected_exprs.is_empty() {
        mind_sections.push(list("protected", protected_exprs));
    }
    if !checkpoint_exprs.is_empty() {
        mind_sections.push(list("checkpoints", checkpoint_exprs));
    }

    (
        list("mind", mind_sections),
        resident_frame_ids,
        retired_frame_ids,
    )
}

fn pressure_level_for(
    estimated_tokens: usize,
    soft_limit: usize,
    critical_limit: usize,
) -> PressureLevel {
    let notice_at = soft_limit.saturating_mul(3) / 4;
    if estimated_tokens >= critical_limit {
        PressureLevel::Critical
    } else if estimated_tokens >= soft_limit {
        PressureLevel::Warning
    } else if estimated_tokens >= notice_at {
        PressureLevel::Notice
    } else {
        PressureLevel::Normal
    }
}

fn build_directive_expr(level: PressureLevel, bounded_slice: bool) -> Option<SExpr> {
    match level {
        PressureLevel::Normal | PressureLevel::Notice | PressureLevel::Warning => None,
        PressureLevel::Critical => {
            let mut text = String::from(
                "CRITICAL MAINTENANCE MODE: Context reached critical pressure and must release capacity before more external work. Physical tools are paused while tool schemas remain visible for cache stability. Use context_tx to preserve required state and retire stale or absorbed @eN observations; use recall only if missing essential evidence. After context_tx commits, the Runtime reevaluates pressure and projects the updated Context.",
            );
            if bounded_slice {
                text.push_str(
                    " Current Inbox shows a bounded preview slice of active observations so this maintenance request stays receivable; omitted observations remain persisted and recallable.",
                );
            }
            Some(list(
                "directive",
                vec![
                    pair("phase", atom("critical-maintenance")),
                    pair("instruction", atom(text)),
                ],
            ))
        }
    }
}

fn build_recall_hint_expr(
    non_resident_observation_count: usize,
    retired_observation_count: u64,
    retired_frame_count: usize,
) -> Option<SExpr> {
    if non_resident_observation_count == 0
        && retired_observation_count == 0
        && retired_frame_count == 0
    {
        return None;
    }

    let fields = vec![
        pair("non-resident-observations", atom(non_resident_observation_count)),
        pair("retired-observations", atom(retired_observation_count)),
        pair("retired-frames", atom(retired_frame_count)),
        pair(
            "hint",
            atom("Not projected does not mean nonexistent; use recall when omitted or retired evidence is required."),
        ),
    ];

    Some(list("recall-hint", fields))
}

fn build_meta_expr(
    context_id: &str,
    mind_version: u64,
    state_hash: &str,
    opts: &ProjectOptions,
    hard_limit: usize,
    soft_limit: usize,
    critical_limit: usize,
    reported_pressure_tokens: usize,
    mind_tokens: usize,
    inbox_tokens: usize,
    level: PressureLevel,
    bounded_maintenance_slice: bool,
) -> SExpr {
    let remaining_tokens = hard_limit.saturating_sub(reported_pressure_tokens);
    let mut meta_fields = vec![
        pair("context-id", atom(context_id)),
        pair("rev", atom(mind_version)),
        pair("state-hash", atom(state_hash)),
        pair("turn", atom(opts.turn)),
        pair("budget-tokens", atom(hard_limit)),
        pair("soft-limit", atom(soft_limit)),
        pair("critical-limit", atom(critical_limit)),
        pair("estimated-tokens", atom(reported_pressure_tokens)),
        pair("mind-tokens", atom(mind_tokens)),
        pair("inbox-tokens", atom(inbox_tokens)),
        pair("remaining-tokens", atom(remaining_tokens)),
        pair("pressure", atom(level.as_str())),
    ];
    if bounded_maintenance_slice {
        meta_fields.push(pair("bounded-maintenance-slice", atom("true")));
    }
    list("meta", meta_fields)
}

fn build_context_children(
    meta: SExpr,
    inbox_expr: SExpr,
    mind_expr: SExpr,
    host_slots: &[crate::model::HostStateSlot],
    directive_expr: Option<SExpr>,
    recall_hint_expr: Option<SExpr>,
) -> Vec<SExpr> {
    let mut children = Vec::new();
    children.push(meta);
    children.push(inbox_expr);
    children.push(mind_expr);

    if !host_slots.is_empty() {
        let mut slot_exprs = Vec::with_capacity(host_slots.len());
        for slot in host_slots {
            let parsed_slot = parse(&slot.body_sexpr).unwrap_or_else(|_| atom(&slot.body_sexpr));
            slot_exprs.push(pair(&slot.name, parsed_slot));
        }
        children.push(list("host-state", slot_exprs));
    }

    if let Some(directive) = directive_expr {
        children.push(directive);
    }
    if let Some(recall_hint) = recall_hint_expr {
        children.push(recall_hint);
    }
    children
}

/// Renders Inbox-First canonical Structured Context S-expression, enforces unified
/// token pressure evaluation (`Normal` / `Notice` / `Warning` / `Critical`) with
/// optional bounded critical-maintenance Inbox slicing (never silently dropping
/// Mind frames), and records residency metadata into `ContextViewManifest`.
pub fn render_context(
    context_id: &str,
    state: &MindState,
    state_hash: &str,
    observations: &[ObservationRecord],
    total_observation_count: u64,
    retired_observation_count: u64,
    references: &ContextReferences,
    opts: &ProjectOptions,
) -> ProjectedContext {
    let (hard_limit, soft_limit, maintenance_reserve, critical_limit, inbox_token_budget) =
        opts.resolved_limits();

    let mut sorted_obs: Vec<&ObservationRecord> = observations
        .iter()
        .filter(|obs| !state.retired.contains(&obs.id))
        .collect();
    // Keep current-turn pointers first, then newest-first.
    sorted_obs.sort_by(|a, b| {
        let a_ptr = opts.current_turn_pointer_ids.contains(&a.id);
        let b_ptr = opts.current_turn_pointer_ids.contains(&b.id);
        b_ptr.cmp(&a_ptr).then_with(|| b.seq.cmp(&a.seq))
    });

    let mut inbox_items = Vec::new();
    let mut resident_observation_ids = BTreeSet::new();
    let mut used_inbox_tokens = 0usize;
    let mut has_regular_inbox_item = false;

    for obs in &sorted_obs {
        let is_current_pointer = opts.current_turn_pointer_ids.contains(&obs.id);
        if !is_current_pointer && inbox_items.len() >= opts.inbox_limit {
            break;
        }
        let entry = build_event_expr(obs, is_current_pointer, None);
        let entry_tokens = estimate_text_tokens(&entry.to_string());
        if !is_current_pointer
            && has_regular_inbox_item
            && used_inbox_tokens.saturating_add(entry_tokens) > inbox_token_budget
        {
            break;
        }
        if !is_current_pointer {
            has_regular_inbox_item = true;
        }
        used_inbox_tokens = used_inbox_tokens.saturating_add(entry_tokens);
        resident_observation_ids.insert(obs.id.clone());
        inbox_items.push(entry);
    }

    let (mind_expr, resident_frame_ids, retired_frame_ids) = build_mind_expr(state, references);
    let mind_tokens = estimate_text_tokens(&mind_expr.to_string());

    let active_total = total_observation_count.saturating_sub(retired_observation_count);
    let active_total_usize = usize::try_from(active_total).unwrap_or(usize::MAX);

    let mut inbox_expr = list("inbox", inbox_items);
    let mut inbox_tokens = estimate_text_tokens(&inbox_expr.to_string());
    let mut non_resident_observation_count =
        active_total_usize.saturating_sub(resident_observation_ids.len());

    // First pass: measure preliminary rendered tokens AND unretired active observation load
    // so oversized or evicted unretired observations cannot hide behind short recent replies.
    let base_meta = build_meta_expr(
        context_id,
        state.version,
        state_hash,
        opts,
        hard_limit,
        soft_limit,
        critical_limit,
        mind_tokens.saturating_add(inbox_tokens),
        mind_tokens,
        inbox_tokens,
        PressureLevel::Normal,
        false,
    );
    let base_recall = build_recall_hint_expr(
        non_resident_observation_count,
        retired_observation_count,
        retired_frame_ids.len(),
    );
    let base_root = list(
        "context",
        build_context_children(
            base_meta,
            inbox_expr.clone(),
            mind_expr.clone(),
            &opts.host_slots,
            None,
            base_recall.clone(),
        ),
    );
    let base_tokens = estimate_text_tokens(&base_root.to_string());
    let local_active_obs_tokens: usize = sorted_obs
        .iter()
        .map(|obs| {
            if opts.current_turn_pointer_ids.contains(&obs.id) {
                16
            } else {
                estimate_text_tokens(&obs.body)
            }
        })
        .sum();
    let total_active_obs_tokens = opts
        .total_active_observation_tokens
        .unwrap_or(local_active_obs_tokens)
        .max(inbox_tokens);
    let non_inbox_base = base_tokens.saturating_sub(inbox_tokens);
    let pressure_basis_tokens = base_tokens.max(non_inbox_base.saturating_add(total_active_obs_tokens));
    let level = pressure_level_for(pressure_basis_tokens, soft_limit, critical_limit);

    let mut bounded_maintenance_slice = false;

    // Second pass: if Critical and even the request exceeds hard_limit or active
    // unretired observations were evicted from Inbox, enable bounded critical-maintenance
    // Inbox slicing (oldest maintenance candidates first, preserving all Mind frames).
    if level == PressureLevel::Critical {
        let critical_probe = list(
            "context",
            build_context_children(
                build_meta_expr(
                    context_id,
                    state.version,
                    state_hash,
                    opts,
                    hard_limit,
                    soft_limit,
                    critical_limit,
                    pressure_basis_tokens,
                    mind_tokens,
                    inbox_tokens,
                    PressureLevel::Critical,
                    false,
                ),
                inbox_expr.clone(),
                mind_expr.clone(),
                &opts.host_slots,
                build_directive_expr(PressureLevel::Critical, false),
                build_recall_hint_expr(
                    non_resident_observation_count,
                    retired_observation_count,
                    retired_frame_ids.len(),
                ),
            ),
        );
        if estimate_text_tokens(&critical_probe.to_string()) > hard_limit
            || non_resident_observation_count > 0
        {
            bounded_maintenance_slice = true;
            let empty_inbox_probe = list(
                "context",
                build_context_children(
                    build_meta_expr(
                        context_id,
                        state.version,
                        state_hash,
                        opts,
                        hard_limit,
                        soft_limit,
                        critical_limit,
                        pressure_basis_tokens,
                        mind_tokens,
                        0,
                        PressureLevel::Critical,
                        true,
                    ),
                    list("inbox", Vec::new()),
                    mind_expr.clone(),
                    &opts.host_slots,
                    build_directive_expr(PressureLevel::Critical, true),
                    build_recall_hint_expr(
                        active_total_usize,
                        retired_observation_count,
                        retired_frame_ids.len(),
                    ),
                ),
            );
            let fixed_tokens = estimate_text_tokens(&empty_inbox_probe.to_string());
            let slice_budget = hard_limit.saturating_sub(fixed_tokens);

            let mut slice_items = Vec::new();
            let mut slice_resident = BTreeSet::new();
            let mut used_slice_tokens = 0usize;
            let mut has_regular_slice_item = false;

            // Always include current-turn pointers first.
            for obs in &sorted_obs {
                if opts.current_turn_pointer_ids.contains(&obs.id) {
                    let entry = build_event_expr(obs, true, None);
                    used_slice_tokens =
                        used_slice_tokens.saturating_add(estimate_text_tokens(&entry.to_string()));
                    slice_resident.insert(obs.id.clone());
                    slice_items.push(entry);
                }
            }

            // Oldest maintenance candidates first so the model can retire stale prefix batches.
            let mut oldest_candidates: Vec<&ObservationRecord> = sorted_obs
                .iter()
                .copied()
                .filter(|obs| !opts.current_turn_pointer_ids.contains(&obs.id))
                .collect();
            oldest_candidates.sort_by_key(|obs| obs.seq);

            for obs in oldest_candidates {
                let entry = build_event_expr(
                    obs,
                    false,
                    Some(truncate_chars_preview(
                        &obs.body,
                        CRITICAL_MAINTENANCE_PREVIEW_CHARS,
                    )),
                );
                let entry_tokens = estimate_text_tokens(&entry.to_string());
                if used_slice_tokens.saturating_add(entry_tokens) > slice_budget {
                    if !has_regular_slice_item && mind_tokens < hard_limit {
                        // Ensure at least the oldest non-pointer candidate is visible so the
                        // model can immediately inspect its preview and retire/distill it.
                        slice_resident.insert(obs.id.clone());
                        slice_items.push(entry);
                    }
                    break;
                }
                has_regular_slice_item = true;
                used_slice_tokens = used_slice_tokens.saturating_add(entry_tokens);
                slice_resident.insert(obs.id.clone());
                slice_items.push(entry);
            }

            resident_observation_ids = slice_resident;
            inbox_expr = list("inbox", slice_items);
            inbox_tokens = estimate_text_tokens(&inbox_expr.to_string());
            non_resident_observation_count =
                active_total_usize.saturating_sub(resident_observation_ids.len());
        }
    }

    let directive_expr = build_directive_expr(level, bounded_maintenance_slice);
    let recall_hint_expr = build_recall_hint_expr(
        non_resident_observation_count,
        retired_observation_count,
        retired_frame_ids.len(),
    );

    // Fixed-point pass (at most 3 iterations) so rendered size stabilizes while
    // `(meta (estimated-tokens ...))` preserves full active pressure even during bounded slicing.
    let mut rendered_tokens = mind_tokens.saturating_add(inbox_tokens);
    let mut rendered_sexpr = String::new();
    for _ in 0..3 {
        let reported_pressure_tokens = pressure_basis_tokens.max(rendered_tokens);
        let meta = build_meta_expr(
            context_id,
            state.version,
            state_hash,
            opts,
            hard_limit,
            soft_limit,
            critical_limit,
            reported_pressure_tokens,
            mind_tokens,
            inbox_tokens,
            level,
            bounded_maintenance_slice,
        );
        let root = list(
            "context",
            build_context_children(
                meta,
                inbox_expr.clone(),
                mind_expr.clone(),
                &opts.host_slots,
                directive_expr.clone(),
                recall_hint_expr.clone(),
            ),
        );
        rendered_sexpr = root.to_string();
        let next_tokens = estimate_text_tokens(&rendered_sexpr);
        if next_tokens == rendered_tokens {
            break;
        }
        rendered_tokens = next_tokens;
    }

    let full_pressure_tokens = pressure_basis_tokens.max(rendered_tokens);
    let overhead_tokens = rendered_tokens.saturating_sub(mind_tokens.saturating_add(inbox_tokens));
    let remaining_tokens = hard_limit.saturating_sub(full_pressure_tokens);

    let retired_obs_set: HashSet<&str> = state
        .retired
        .iter()
        .filter(|id| !retired_frame_ids.contains(*id))
        .map(String::as_str)
        .collect();
    let retired_observation_ids: BTreeSet<String> =
        retired_obs_set.into_iter().map(ToString::to_string).collect();

    let pressure = ContextPressure {
        level,
        estimated_tokens: full_pressure_tokens,
        mind_tokens,
        inbox_tokens,
        overhead_tokens,
        soft_limit,
        hard_limit,
        maintenance_reserve,
        critical_limit,
        remaining_tokens,
        active_frames: resident_frame_ids.len(),
        active_observations: active_total_usize,
        non_resident_observations: non_resident_observation_count,
        bounded_maintenance_slice,
    };

    let manifest = ContextViewManifest {
        context_id: context_id.to_string(),
        mind_version: state.version,
        state_hash: state_hash.to_string(),
        active_frame_count: resident_frame_ids.len(),
        resident_observation_count: resident_observation_ids.len(),
        non_resident_observation_count,
        resident_frame_ids,
        resident_observation_ids,
        retired_frame_ids,
        retired_observation_ids,
        total_observation_count,
    };

    ProjectedContext {
        rendered_sexpr,
        mind_version: state.version,
        state_hash: state_hash.to_string(),
        estimated_tokens: rendered_tokens,
        pressure,
        manifest,
    }
}
