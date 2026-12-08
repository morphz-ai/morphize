use chrono::Utc;
use morphize_context::{
    apply_context_transaction, context_state_commitment, context_state_hash,
    finalize_eligible_retirements, parse_context_transaction, render_context,
    render_static_protocol, transaction_reference_candidates, ContextReferences,
    FrameRetirementPolicy, HostStateSlot, MindState, ObservationKind, ObservationRecord,
    PressureLevel, ProjectOptions,
};
use std::collections::{BTreeSet, HashSet};

fn obs(seq: u64, turn: u64, kind: ObservationKind, body: &str) -> ObservationRecord {
    ObservationRecord {
        seq,
        id: format!("obs-{seq}"),
        external_id: Some(format!("ext-{seq}")),
        host_seq: Some(i64::try_from(seq).unwrap()),
        turn,
        kind,
        tool_name: None,
        body: body.to_string(),
        body_tokens: 16,
        created_at: Utc::now(),
    }
}

#[test]
fn core_profile_13_verbs_and_merkle_commitment_work() {
    let observations = vec![
        obs(1, 1, ObservationKind::UserMessage, "Codename is Apollo and DB is Postgres"),
        obs(2, 1, ObservationKind::AssistantMessage, "Understood, noted Apollo"),
    ];
    let refs = ContextReferences::from_observations(&observations);
    let obs_ids: HashSet<String> = observations.iter().map(|o| o.id.clone()).collect();

    let s0 = MindState::default();
    let h0 = context_state_hash(&s0).unwrap();

    // 1. create + derive + protect + relate + checkpoint
    let tx1 = r#"(context-tx (base-version 0)
        (create f-goal (goal "Build Morphize Core"))
        (derive f-codename (from @e1) (fact "Codename is Apollo"))
        (protect f-codename)
        (relate f-codename supports f-goal)
        (checkpoint cp-1))"#;
    let r1 = apply_context_transaction(
        "ctx-1",
        &s0,
        &h0,
        tx1,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();
    assert_eq!(r1.next_state.version, 1);
    assert_eq!(r1.next_state.frames.len(), 2);
    assert_eq!(r1.next_state.relations.len(), 1);
    assert_eq!(r1.next_state.checkpoints.len(), 1);
    assert!(r1.next_state.protected.contains("f-codename"));
    assert_eq!(
        r1.commitment.state_hash(),
        context_state_hash(&r1.next_state).unwrap()
    );

    // 2. revise + place + retire observation
    let s1 = r1.next_state;
    let h1 = context_state_hash(&s1).unwrap();
    let tx2 = r#"(context-tx (base-version 1) (reason "distilled e1 into f-codename")
        (revise f-codename (from @e1 @e2) (fact "Codename is Apollo (verified)"))
        (place f-codename first)
        (retire @e1))"#;
    let r2 = apply_context_transaction(
        "ctx-1",
        &s1,
        &h1,
        tx2,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();
    assert_eq!(r2.next_state.version, 2);
    assert_eq!(r2.next_state.frames[0].id, "f-codename");
    assert_eq!(r2.next_state.frames[0].revision, 2);
    assert!(r2.next_state.retired.contains("obs-1"));

    // 3. unprotect + staged retire + cognitive finalization + restore
    let s2 = r2.next_state;
    let h2 = context_state_hash(&s2).unwrap();
    let tx3 = r#"(context-tx (base-version 2) (reason "superseded goal")
        (unrelate f-codename supports f-goal)
        (retire f-goal))"#;
    let r3 = apply_context_transaction(
        "ctx-1",
        &s2,
        &h2,
        tx3,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::cognitive(1, 2),
    )
    .unwrap();
    assert!(r3.next_state.relations.is_empty());
    assert!(r3.next_state.retiring.contains_key("f-goal"));

    // Not eligible at tick 2, eligible at tick 3
    let none_yet = finalize_eligible_retirements(
        "ctx-1",
        &r3.next_state,
        r3.commitment.state_hash(),
        2,
    )
    .unwrap();
    assert!(none_yet.is_none());

    let finalized = finalize_eligible_retirements(
        "ctx-1",
        &r3.next_state,
        r3.commitment.state_hash(),
        3,
    )
    .unwrap()
    .expect("should finalize at eligible tick");
    assert!(finalized.next_state.retired.contains("f-goal"));

    // 4. restore f-goal, unprotect f-codename, drop-checkpoint
    let h4 = finalized.commitment.state_hash().to_string();
    let tx4 = r#"(context-tx (base-version 4) (reason "need f-goal back and clean checkpoint")
        (restore f-goal)
        (unprotect f-codename)
        (drop-checkpoint cp-1))"#;
    let r4 = apply_context_transaction(
        "ctx-1",
        &finalized.next_state,
        &h4,
        tx4,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();
    assert!(!r4.next_state.retired.contains("f-goal"));
    assert!(!r4.next_state.protected.contains("f-codename"));
    assert!(r4.next_state.checkpoints.is_empty());

    // 5. checkpoint + mutate + rollback
    let h5 = r4.commitment.state_hash().to_string();
    let tx5 = r#"(context-tx (base-version 5) (checkpoint cp-2) (create f-temp (tmp "x")))"#;
    let r5 = apply_context_transaction(
        "ctx-1",
        &r4.next_state,
        &h5,
        tx5,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();
    assert_eq!(r5.next_state.frames.len(), 3);

    let tx6 = r#"(context-tx (base-version 6) (reason "revert temp") (rollback cp-2))"#;
    let r6 = apply_context_transaction(
        "ctx-1",
        &r5.next_state,
        r5.commitment.state_hash(),
        tx6,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();
    assert_eq!(r6.next_state.frames.len(), 2);
    assert!(r6.next_state.frames.iter().all(|f| f.id != "f-temp"));
    assert_eq!(
        r6.commitment,
        context_state_commitment(&r6.next_state).unwrap()
    );
}

#[test]
fn mvcc_auto_rebase_and_conflict_guards_work() {
    let refs = ContextReferences::default();
    let obs_ids = HashSet::new();
    let s0 = MindState::default();
    let h0 = context_state_hash(&s0).unwrap();

    // Seed two frames at v1 -> v2
    let r1 = apply_context_transaction(
        "ctx",
        &s0,
        &h0,
        r#"(context-tx (base-version 0) (create f-a (val 1)) (create f-b (val 2)))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();
    // Advance to v2 editing f-a
    let r2 = apply_context_transaction(
        "ctx",
        &r1.next_state,
        r1.commitment.state_hash(),
        r#"(context-tx (base-version 1) (revise f-a (val 10)))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();

    // Disjoint tx with stale base-version 1 touching f-b auto-rebases cleanly!
    let rebased = apply_context_transaction(
        "ctx",
        &r2.next_state,
        r2.commitment.state_hash(),
        r#"(context-tx (base-version 1) (revise f-b (val 20)))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();
    assert!(rebased.rebased);
    assert_eq!(rebased.next_state.version, 3);
    assert_eq!(rebased.next_state.frames[0].body, "(val 10)");
    assert_eq!(rebased.next_state.frames[1].body, "(val 20)");

    // Contended tx with stale base-version 1 touching f-a MUST reject!
    let err = apply_context_transaction(
        "ctx",
        &r2.next_state,
        r2.commitment.state_hash(),
        r#"(context-tx (base-version 1) (revise f-a (val 99)))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap_err();
    assert!(err.contains("MVCC conflict"));
}

#[test]
fn validation_rejects_invalid_verbs_and_missing_reasons() {
    let refs = ContextReferences::from_pairs([(1, "obs-1".to_string())]);
    let obs_ids = HashSet::from(["obs-1".to_string()]);
    let s0 = MindState::default();
    let h0 = context_state_hash(&s0).unwrap();

    // create forbids (from ...)
    let err_create_from = apply_context_transaction(
        "ctx",
        &s0,
        &h0,
        r#"(context-tx (base-version 0) (create f1 (from @e1) (fact x)))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap_err();
    assert!(err_create_from.contains("create forbids (from"));

    // retire requires reason
    let err_retire_reason = apply_context_transaction(
        "ctx",
        &s0,
        &h0,
        r#"(context-tx (base-version 0) (retire @e1))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap_err();
    assert!(err_retire_reason.contains("reason"));

    // unknown @e99 reference
    let err_unknown = apply_context_transaction(
        "ctx",
        &s0,
        &h0,
        r#"(context-tx (base-version 0) (derive f1 (from @e99) (fact x)))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap_err();
    assert!(err_unknown.contains("@e99"));

    // candidate extraction
    let parsed = parse_context_transaction(
        r#"(context-tx (base-version 0) (derive f1 (from @e1 f0) (fact x)))"#,
    )
    .unwrap();
    let cands = transaction_reference_candidates(&parsed).unwrap();
    assert!(cands.contains("@e1"));
    assert!(cands.contains("f0"));
}

#[test]
fn inbox_first_rendering_and_current_turn_pointer_work() {
    let observations = vec![
        obs(1, 1, ObservationKind::UserMessage, "First historical message"),
        obs(2, 2, ObservationKind::UserMessage, "Current turn secret payload DO NOT DUPLICATE"),
    ];
    let refs = ContextReferences::from_observations(&observations);
    let obs_ids: HashSet<String> = observations.iter().map(|o| o.id.clone()).collect();
    let s0 = MindState::default();
    let h0 = context_state_hash(&s0).unwrap();
    let r1 = apply_context_transaction(
        "ctx-1",
        &s0,
        &h0,
        r#"(context-tx (base-version 0) (derive f-1 (from @e1) (fact "summary of e1")))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();

    let projected = render_context(
        "ctx-1",
        &r1.next_state,
        r1.commitment.state_hash(),
        &observations,
        2,
        0,
        &refs,
        &ProjectOptions {
            turn: 2,
            token_budget: 16_000,
            inbox_limit: 20,
            inbox_char_budget: 8_000,
            current_turn_pointer_ids: BTreeSet::from(["obs-2".to_string()]),
            host_slots: vec![HostStateSlot {
                name: "dsh-session".to_string(),
                body_sexpr: "(host (profile web))".to_string(),
            }],
            ..Default::default()
        },
    );

    assert!(projected.rendered_sexpr.contains("current-turn-below"));
    assert!(!projected.rendered_sexpr.contains("DO NOT DUPLICATE"));
    assert!(projected.rendered_sexpr.contains("(inbox "));
    assert!(projected.rendered_sexpr.contains("(mind "));
    assert!(projected.rendered_sexpr.contains("(host-state "));
    let inbox_pos = projected.rendered_sexpr.find("(inbox ").unwrap();
    let mind_pos = projected.rendered_sexpr.find("(mind ").unwrap();
    assert!(inbox_pos < mind_pos, "Inbox must appear before Mind");
    assert_eq!(projected.manifest.resident_frame_ids.len(), 1);
    assert_eq!(projected.manifest.resident_observation_ids.len(), 2);

    let proto = render_static_protocol(&[]);
    assert!(proto.contains("morphize-protocol"));
    assert!(proto.contains("context_tx"));
    assert!(proto.contains("pressure-rule"));
}

#[test]
fn context_pressure_tiers_and_bounded_maintenance_slice_work() {
    let observations = vec![obs(1, 1, ObservationKind::UserMessage, "hello")];
    let refs = ContextReferences::from_observations(&observations);
    let s0 = MindState::default();
    let h0 = context_state_hash(&s0).unwrap();

    // 1. Normal
    let p_norm = render_context(
        "ctx-p",
        &s0,
        &h0,
        &observations,
        1,
        0,
        &refs,
        &ProjectOptions {
            turn: 1,
            token_budget: 2_000,
            soft_token_limit: Some(1_200),
            maintenance_reserve_tokens: Some(400),
            ..Default::default()
        },
    );
    assert_eq!(p_norm.pressure.level, PressureLevel::Normal);
    assert!(!p_norm.pressure.bounded_maintenance_slice);
    assert!(p_norm
        .rendered_sexpr
        .contains(&format!("(estimated-tokens {})", p_norm.estimated_tokens)));
    assert_eq!(p_norm.estimated_tokens, p_norm.pressure.estimated_tokens);

    // 2. Notice (>= 75% of soft_limit, < soft_limit)
    let base_tokens = p_norm.estimated_tokens;
    let p_notice = render_context(
        "ctx-p",
        &s0,
        &h0,
        &observations,
        1,
        0,
        &refs,
        &ProjectOptions {
            turn: 1,
            token_budget: 400,
            soft_token_limit: Some(base_tokens + 15),
            maintenance_reserve_tokens: Some(100),
            ..Default::default()
        },
    );
    assert_eq!(p_notice.pressure.level, PressureLevel::Notice);
    assert!(!p_notice.rendered_sexpr.contains("(directive "));

    // 3. Warning (>= soft_limit, < critical_limit) — must NOT inject directive or organizing-debt
    let p_warn = render_context(
        "ctx-p",
        &s0,
        &h0,
        &observations,
        1,
        0,
        &refs,
        &ProjectOptions {
            turn: 2,
            token_budget: 400,
            soft_token_limit: Some(base_tokens.saturating_sub(10).max(1)),
            maintenance_reserve_tokens: Some(80),
            ..Default::default()
        },
    );
    assert_eq!(p_warn.pressure.level, PressureLevel::Warning);
    assert!(p_warn.rendered_sexpr.contains("(pressure warning)"));
    assert!(!p_warn.rendered_sexpr.contains("(directive "));
    assert!(!p_warn.rendered_sexpr.contains("(organizing-debt "));

    // 4. Critical + bounded_maintenance_slice when large inbox exceeds hard_limit, preserving all Mind frames
    //    and keeping full active pressure in `pressure.estimated_tokens` while bounded render fits <= 650
    let big_body = "x".repeat(3_600);
    let big_obs = vec![
        obs(1, 1, ObservationKind::UserMessage, &big_body),
        obs(2, 2, ObservationKind::UserMessage, "current question"),
    ];
    let big_refs = ContextReferences::from_observations(&big_obs);
    let obs_ids: HashSet<String> = big_obs.iter().map(|o| o.id.clone()).collect();
    let tx_res = apply_context_transaction(
        "ctx-p",
        &s0,
        &h0,
        r#"(context-tx (base-version 0)
            (create f1 (fact "Rule A must stay"))
            (create f2 (fact "Rule B must stay")))"#,
        &big_refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();

    let p_crit = render_context(
        "ctx-p",
        &tx_res.next_state,
        tx_res.commitment.state_hash(),
        &big_obs,
        2,
        0,
        &big_refs,
        &ProjectOptions {
            turn: 2,
            token_budget: 650,
            soft_token_limit: Some(300),
            maintenance_reserve_tokens: Some(250),
            current_turn_pointer_ids: BTreeSet::from(["obs-2".to_string()]),
            ..Default::default()
        },
    );
    assert_eq!(p_crit.pressure.level, PressureLevel::Critical);
    assert!(p_crit.pressure.bounded_maintenance_slice);
    assert!(p_crit.pressure.estimated_tokens >= p_crit.pressure.critical_limit);
    assert!(p_crit.estimated_tokens <= 650);
    assert!(p_crit.rendered_sexpr.contains("(phase critical-maintenance)"));
    assert!(p_crit.rendered_sexpr.contains("(bounded-maintenance-slice true)"));
    assert!(p_crit.rendered_sexpr.contains("[truncated; use recall]"));
    assert!(!p_crit.rendered_sexpr.contains("(evicted-recent "));
    assert!(p_crit.manifest.resident_frame_ids.contains("f1"));
    assert!(p_crit.manifest.resident_frame_ids.contains("f2"));
    assert!(p_crit.rendered_sexpr.contains("Rule A must stay"));
    assert!(p_crit.rendered_sexpr.contains("Rule B must stay"));
}

#[test]
fn mvcc_retiring_checkpoint_rollback_and_conflict_matrix_work() {
    let observations = vec![
        obs(1, 1, ObservationKind::UserMessage, "Fact alpha"),
        obs(2, 2, ObservationKind::UserMessage, "Fact beta"),
    ];
    let refs = ContextReferences::from_observations(&observations);
    let obs_ids: HashSet<String> = observations.iter().map(|o| o.id.clone()).collect();

    let s0 = MindState::default();
    let h0 = context_state_hash(&s0).unwrap();

    // v1: create f1, f2 and checkpoint cp1
    let r1 = apply_context_transaction(
        "ctx-mvcc",
        &s0,
        &h0,
        r#"(context-tx (base-version 0)
            (create f1 (fact "alpha v1"))
            (create f2 (fact "beta v1"))
            (checkpoint cp1))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::cognitive(1, 2),
    )
    .unwrap();
    assert_eq!(r1.next_state.version, 1);
    assert_eq!(r1.next_state.checkpoints.len(), 1);

    // v2: place f1 into retiring window (eligible at tick 4 = current 2 + window 2), revise f2
    let r2 = apply_context_transaction(
        "ctx-mvcc",
        &r1.next_state,
        r1.commitment.state_hash(),
        r#"(context-tx (base-version 1) (reason "begin retiring f1")
            (retire f1)
            (revise f2 (fact "beta v2")))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::cognitive(2, 2),
    )
    .unwrap();
    assert!(r2.next_state.retiring.contains_key("f1"));
    assert!(!r2.next_state.retired.contains("f1"));

    // Too early at tick 3 -> no finalization
    assert!(finalize_eligible_retirements(
        "ctx-mvcc",
        &r2.next_state,
        r2.commitment.state_hash(),
        3,
    )
    .unwrap()
    .is_none());

    // Eligible at tick 4 -> f1 moves from retiring to retired
    let r3 = finalize_eligible_retirements(
        "ctx-mvcc",
        &r2.next_state,
        r2.commitment.state_hash(),
        4,
    )
    .unwrap()
    .expect("f1 retirement must finalize at tick 4");
    assert!(r3.next_state.retired.contains("f1"));
    assert!(!r3.next_state.retiring.contains_key("f1"));

    // Stale write touching disjoint frame f3 (from base-version 1) auto-rebases cleanly onto v3
    let r4_rebase = apply_context_transaction(
        "ctx-mvcc",
        &r3.next_state,
        r3.commitment.state_hash(),
        r#"(context-tx (base-version 1)
            (create f3 (fact "gamma")))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();
    assert!(r4_rebase.rebased);
    assert_eq!(r4_rebase.next_state.version, 4);

    // Stale write from base-version 1 touching f2 (revised in v2) fails with conflict
    let conflict_f2 = apply_context_transaction(
        "ctx-mvcc",
        &r4_rebase.next_state,
        r4_rebase.commitment.state_hash(),
        r#"(context-tx (base-version 1)
            (revise f2 (fact "stale beta overwrite")))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    );
    assert!(conflict_f2.is_err());

    // Stale rollback from base-version 1 must be rejected (rollback never auto-rebases)
    let stale_rollback = apply_context_transaction(
        "ctx-mvcc",
        &r4_rebase.next_state,
        r4_rebase.commitment.state_hash(),
        r#"(context-tx (base-version 1) (reason "stale rollback") (rollback cp1))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    );
    assert!(stale_rollback.is_err());

    // Exact base-version rollback restores f1/f2 before retiring and removes f3
    let r5_rollback = apply_context_transaction(
        "ctx-mvcc",
        &r4_rebase.next_state,
        r4_rebase.commitment.state_hash(),
        r#"(context-tx (base-version 4) (reason "restore cp1") (rollback cp1))"#,
        &refs,
        &obs_ids,
        FrameRetirementPolicy::immediate(),
    )
    .unwrap();
    assert!(!r5_rollback.next_state.retired.contains("f1"));
    assert!(!r5_rollback.next_state.frames.iter().any(|f| f.id == "f3"));
    assert_eq!(
        r5_rollback
            .next_state
            .frames
            .iter()
            .find(|f| f.id == "f2")
            .unwrap()
            .body,
        r#"(fact "beta v1")"#
    );
}
