use morphize_context::model::{ObservationKind, PressureLevel};
use morphize_context::ProjectOptions;
use morphize_memory::{
    IngestObservationInput, MorphizeEngine, RecallMode, RecallRequest,
};
use sqlx::sqlite::SqlitePoolOptions;
use sqlx::Row;
use std::collections::BTreeSet;
use tempfile::tempdir;

#[tokio::test]
async fn memory_engine_full_round_trip_and_cjk_fts5_recall() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("morphize.db");
    let engine = MorphizeEngine::open(&db_path).await.unwrap();

    // 1. Pre-step ingest (host_seq = None) then reconcile with committed host_seq
    let r1 = engine
        .ingest_observations(
            "sess-1",
            vec![
                IngestObservationInput {
                    external_id: Some("msg-1".to_string()),
                    host_seq: None,
                    turn: 1,
                    kind: ObservationKind::UserMessage,
                    tool_name: None,
                    body: "We need strict 权限 management and fast 回滚 on Project Apollo."
                        .to_string(),
                },
                IngestObservationInput {
                    external_id: Some("msg-2".to_string()),
                    host_seq: Some(2),
                    turn: 1,
                    kind: ObservationKind::AssistantMessage,
                    tool_name: None,
                    body: "Understood, designing Apollo authorization & rollback.".to_string(),
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!(r1.inserted_count, 2);
    assert_eq!(r1.deduplicated_count, 0);
    assert_eq!(r1.items[0].ref_alias, "@e1");
    assert_eq!(r1.items[1].ref_alias, "@e2");

    // Re-ingest msg-1 with host_seq = Some(1) -> must deduplicate!
    let r_dup = engine
        .ingest_observations(
            "sess-1",
            vec![IngestObservationInput {
                external_id: Some("msg-1".to_string()),
                host_seq: Some(1),
                turn: 1,
                kind: ObservationKind::UserMessage,
                tool_name: None,
                body: "ignored duplicate body".to_string(),
            }],
        )
        .await
        .unwrap();
    assert_eq!(r_dup.inserted_count, 0);
    assert_eq!(r_dup.deduplicated_count, 1);
    assert_eq!(r_dup.items[0].seq, 1);
    assert_eq!(r_dup.items[0].ref_alias, "@e1");

    // 2. Project turn 1 with current-turn pointer on obs-1
    let p1 = engine
        .project(
            "sess-1",
            ProjectOptions {
                turn: 1,
                current_turn_pointer_ids: BTreeSet::from(["obs-1".to_string()]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(p1.mind_version, 0);
    assert!(p1.rendered_sexpr.contains("current-turn-below"));
    assert!(!p1.rendered_sexpr.contains("Project Apollo"));

    // 3. Commit context_tx: derive frame f1, protect, retire @e1
    let tx1 = engine
        .apply_context_tx(
            "sess-1",
            r#"(context-tx (base-version 0) (reason "distilled msg-1 into f1")
                (derive f1 (from @e1) (fact "Project Apollo requires RBAC and fast rollback"))
                (protect f1)
                (retire @e1))"#,
        )
        .await
        .unwrap();
    assert_eq!(tx1.new_version, 1);
    assert!(!tx1.rebased);

    // Project turn 2: @e1 should be absent from inbox; f1 should be resident in mind; recall-hint shows retired count
    let p2 = engine
        .project(
            "sess-1",
            ProjectOptions {
                turn: 2,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(p2.mind_version, 1);
    assert!(!p2.manifest.resident_observation_ids.contains("obs-1"));
    assert!(p2.manifest.resident_frame_ids.contains("f1"));
    assert!(p2.rendered_sexpr.contains("RBAC and fast rollback"));

    // 4. Recall: search for Chinese 2-char term "权限" and "回滚" -> hits retired obs-1 (non-resident)!
    let cjk_page = engine
        .recall(
            "sess-1",
            RecallRequest {
                mode: RecallMode::Search,
                query: Some("权限 回滚".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        cjk_page.hits.iter().any(|h| h.item_id == "obs-1" && h.retired && !h.resident),
        "expected CJK 2-char FTS5 recall to hit retired obs-1, got {:?}",
        cjk_page.hits
    );

    // Search for "RBAC" (which is ONLY inside resident frame f1) -> visible AND non_resident excludes f1 by default!
    let resident_excluded = engine
        .recall(
            "sess-1",
            RecallRequest {
                mode: RecallMode::Search,
                query: Some("RBAC".to_string()),
                include_resident: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        resident_excluded.hits.iter().all(|h| h.item_id != "f1"),
        "resident frame f1 must be excluded unless include_resident=true"
    );

    let resident_included = engine
        .recall(
            "sess-1",
            RecallRequest {
                mode: RecallMode::Search,
                query: Some("RBAC".to_string()),
                include_resident: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(resident_included.hits.iter().any(|h| h.item_id == "f1" && h.resident));

    // ById and Range recall
    let by_id = engine
        .recall(
            "sess-1",
            RecallRequest {
                mode: RecallMode::ById,
                ids: vec!["@e1".to_string(), "f1".to_string()],
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(by_id.hits.len(), 2);

    let range_page = engine
        .recall(
            "sess-1",
            RecallRequest {
                mode: RecallMode::Range,
                from_seq: Some(1),
                to_seq: Some(2),
                include_resident: true,
                limit: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(range_page.hits.len(), 1);
    assert!(range_page.has_more);
    assert_eq!(range_page.next_cursor.as_deref(), Some("1"));

    // Unprotect & retire frame f1 -> RetiredFrames recall finds it
    let tx2 = engine
        .apply_context_tx(
            "sess-1",
            r#"(context-tx (base-version 1) (reason "archive f1")
                (unprotect f1)
                (retire f1))"#,
        )
        .await
        .unwrap();
    assert_eq!(tx2.new_version, 2);

    let retired_frames = engine
        .recall(
            "sess-1",
            RecallRequest {
                mode: RecallMode::RetiredFrames,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(retired_frames.hits.len(), 1);
    assert_eq!(retired_frames.hits[0].item_id, "f1");

    // 5. Crash/reopen persistence check
    let before_inspect = engine.inspect("sess-1").await.unwrap();
    assert_eq!(before_inspect.mind_version, 2);
    assert_eq!(before_inspect.last_host_seq, 2);
    engine.close().await;

    let reopened = MorphizeEngine::open(&db_path).await.unwrap();
    let after_inspect = reopened.inspect("sess-1").await.unwrap();
    assert_eq!(before_inspect, after_inspect);
    reopened.close().await;
}

#[tokio::test]
async fn sqlite_query_plans_are_indexed_without_full_table_scans() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("plan.db");
    let engine = MorphizeEngine::open(&db_path).await.unwrap();
    engine
        .ingest_observations(
            "ctx-plan",
            vec![IngestObservationInput {
                external_id: Some("e1".into()),
                host_seq: Some(1),
                turn: 1,
                kind: ObservationKind::UserMessage,
                tool_name: None,
                body: "Apollo query plan verification".into(),
            }],
        )
        .await
        .unwrap();

    let obs_plan: Vec<String> = sqlx::query(
        "EXPLAIN QUERY PLAN SELECT seq, id FROM morphize_observations WHERE context_id = ? ORDER BY seq DESC LIMIT 10",
    )
    .bind("ctx-plan")
    .fetch_all(engine.pool())
    .await
    .unwrap()
    .into_iter()
    .map(|r| r.get::<String, _>("detail"))
    .collect();
    assert!(
        obs_plan.iter().any(|d| d.contains("SEARCH morphize_observations")),
        "expected SEARCH on morphize_observations index, got {obs_plan:?}"
    );

    let fts_plan: Vec<String> = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT d.doc_kind, d.item_id
           FROM morphize_recall_fts
           JOIN morphize_recall_docs d ON d.fts_rowid = morphize_recall_fts.rowid
           WHERE morphize_recall_fts MATCH '"apollo"' AND d.context_id = ?
           ORDER BY d.seq DESC LIMIT 10"#,
    )
    .bind("ctx-plan")
    .fetch_all(engine.pool())
    .await
    .unwrap()
    .into_iter()
    .map(|r| r.get::<String, _>("detail"))
    .collect();
    assert!(
        fts_plan
            .iter()
            .any(|d| d.contains("morphize_recall_fts VIRTUAL TABLE INDEX")),
        "expected FTS5 virtual table index scan, got {fts_plan:?}"
    );
    assert!(
        fts_plan
            .iter()
            .any(|d| d.contains("SEARCH d USING")),
        "expected indexed join on morphize_recall_docs, got {fts_plan:?}"
    );

    engine.close().await;
}

#[tokio::test]
async fn critical_bounded_projection_concurrency_and_schema_compatibility_work() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("legacy_compat.db");

    // 1. Seed a DB containing legacy `last_projected_mind_version` / `organizing_debt` columns.
    {
        let url = format!("sqlite://{}?mode=rwc", db_path.display());
        let pool = SqlitePoolOptions::new().max_connections(1).connect(&url).await.unwrap();
        sqlx::query(
            r#"CREATE TABLE morphize_contexts (
                   context_id TEXT PRIMARY KEY,
                   cognitive_tick INTEGER NOT NULL DEFAULT 0,
                   last_host_seq INTEGER NOT NULL DEFAULT -1,
                   last_projected_mind_version INTEGER NOT NULL DEFAULT 0,
                   organizing_debt INTEGER NOT NULL DEFAULT 0,
                   latest_manifest_json TEXT,
                   created_at TEXT NOT NULL,
                   updated_at TEXT NOT NULL
               )"#,
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            r#"INSERT INTO morphize_contexts
               (context_id, cognitive_tick, last_host_seq, last_projected_mind_version, organizing_debt, latest_manifest_json, created_at, updated_at)
               VALUES ('legacy-ctx', 0, -1, 0, 2, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"#,
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;
    }

    // Reopen via MorphizeEngine -> existing DB with legacy columns remains fully compatible.
    let engine = MorphizeEngine::open(&db_path).await.unwrap();

    // 2. Critical bounded projection pulls oldest prefix chronologically via indexed ORDER BY seq ASC LIMIT ?
    let mut batch = Vec::new();
    for i in 1..=6u64 {
        let padding = "payload-segment ".repeat(20);
        batch.push(IngestObservationInput {
            external_id: Some(format!("ext-{i}")),
            host_seq: Some(i as i64),
            turn: i,
            kind: ObservationKind::UserMessage,
            tool_name: None,
            body: format!("Topic-{i} {padding}"),
        });
    }
    engine.ingest_observations("legacy-ctx", batch).await.unwrap();

    let p_crit = engine
        .project(
            "legacy-ctx",
            ProjectOptions {
                turn: 6,
                token_budget: 450,
                soft_token_limit: Some(250),
                maintenance_reserve_tokens: Some(150),
                inbox_limit: 2,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(p_crit.pressure.level, PressureLevel::Critical);
    assert!(p_crit.pressure.bounded_maintenance_slice);
    assert!(p_crit.pressure.estimated_tokens >= p_crit.pressure.critical_limit);
    assert!(!p_crit.rendered_sexpr.contains("(organizing-debt "));
    assert!(!p_crit.rendered_sexpr.contains("(evicted-recent "));
    assert!(p_crit.rendered_sexpr.contains("Topic-1"));

    // Verify bounded oldest-first query uses primary key index
    let oldest_plan: Vec<String> = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT seq, id, external_id, host_seq, turn, kind, tool_name, body, body_tokens, created_at
           FROM morphize_observations
           WHERE context_id = ? AND seq < ?
           ORDER BY seq ASC LIMIT ?"#,
    )
    .bind("legacy-ctx")
    .bind(5i64)
    .bind(18i64)
    .fetch_all(engine.pool())
    .await
    .unwrap()
    .into_iter()
    .map(|r| r.get::<String, _>("detail"))
    .collect();
    assert!(
        oldest_plan
            .iter()
            .any(|d| d.contains("SEARCH morphize_observations USING")),
        "expected primary-key index SEARCH for critical oldest-prefix query, got {oldest_plan:?}"
    );

    // 3. Concurrent context_tx + evaluate_pressure serialization
    let big_body = "pressure-burst ".repeat(120);
    engine
        .ingest_observations(
            "conc-ctx",
            vec![IngestObservationInput {
                external_id: Some("big-1".into()),
                host_seq: Some(1),
                turn: 1,
                kind: ObservationKind::UserMessage,
                tool_name: None,
                body: big_body,
            }],
        )
        .await
        .unwrap();

    let compact_opts = ProjectOptions {
        turn: 2,
        token_budget: 450,
        soft_token_limit: Some(200),
        maintenance_reserve_tokens: Some(150),
        ..Default::default()
    };
    let pre_pressure = engine
        .evaluate_pressure("conc-ctx", compact_opts.clone())
        .await
        .unwrap();
    assert_eq!(pre_pressure.level, PressureLevel::Critical);

    // Run 3 concurrent transactions against the same context_id (serialized by engine lock + auto-rebase)
    let tx_a = engine.apply_context_tx(
        "conc-ctx",
        r#"(context-tx (base-version 0) (reason "absorb big-1") (derive f1 (from @e1) (fact "short summary")) (retire @e1))"#,
    );
    let tx_b = engine.apply_context_tx(
        "conc-ctx",
        r#"(context-tx (base-version 0) (create f2 (fact "parallel fact B")))"#,
    );
    let tx_c = engine.apply_context_tx(
        "conc-ctx",
        r#"(context-tx (base-version 0) (create f3 (fact "parallel fact C")))"#,
    );
    let (ra, rb, rc) = tokio::join!(tx_a, tx_b, tx_c);
    assert!(ra.is_ok(), "tx_a failed: {ra:?}");
    assert!(rb.is_ok(), "tx_b failed: {rb:?}");
    assert!(rc.is_ok(), "tx_c failed: {rc:?}");

    let post_pressure = engine
        .evaluate_pressure("conc-ctx", compact_opts.clone())
        .await
        .unwrap();
    assert_ne!(post_pressure.level, PressureLevel::Critical);

    let post_proj = engine.project("conc-ctx", compact_opts).await.unwrap();
    assert!(!post_proj.rendered_sexpr.contains("(organizing-debt "));

    engine.close().await;
}

#[tokio::test]
async fn hard_token_limit_and_bounded_active_observations_work() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("ui_limits.db");
    let engine = MorphizeEngine::open(&db_path).await.unwrap();

    assert_eq!(engine.get_hard_token_limit("ui-ctx").await.unwrap(), None);
    assert!(engine.set_hard_token_limit("ui-ctx", Some(512)).await.is_err());
    assert_eq!(
        engine.set_hard_token_limit("ui-ctx", Some(32_768)).await.unwrap(),
        Some(32_768)
    );
    assert_eq!(
        engine.get_hard_token_limit("ui-ctx").await.unwrap(),
        Some(32_768)
    );

    let mut batch = Vec::new();
    for i in 1..=7u64 {
        batch.push(IngestObservationInput {
            external_id: Some(format!("obs-ext-{i}")),
            host_seq: Some(i as i64),
            turn: i,
            kind: ObservationKind::UserMessage,
            tool_name: None,
            body: format!("Observation payload #{i}"),
        });
    }
    engine.ingest_observations("ui-ctx", batch).await.unwrap();

    engine
        .apply_context_tx(
            "ui-ctx",
            r#"(context-tx (base-version 0) (reason "distill #1 and checkpoint")
                (derive f-1 (from @e1) (fact "First fact"))
                (create f-2 (fact "Second fact"))
                (relate f-1 supports f-2)
                (checkpoint cp-1)
                (retire @e1))"#,
        )
        .await
        .unwrap();

    engine
        .project(
            "ui-ctx",
            ProjectOptions {
                turn: 7,
                token_budget: 32_768,
                inbox_limit: 2,
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let inspection = engine.inspect("ui-ctx").await.unwrap();
    assert_eq!(inspection.hard_token_limit, Some(32_768));
    assert_eq!(inspection.retired_observations, 1);
    assert_eq!(inspection.relations.len(), 1);
    assert_eq!(inspection.relations[0].relation, "supports");
    assert_eq!(inspection.checkpoints.len(), 1);
    assert_eq!(inspection.checkpoints[0].id, "cp-1");

    let page1 = engine
        .list_active_observations("ui-ctx", None, 3)
        .await
        .unwrap();
    assert_eq!(page1.items.len(), 3);
    assert!(page1.has_more);
    assert_eq!(page1.items[0].seq, 7);
    assert!(page1.items[0].resident);
    assert_eq!(page1.items[1].seq, 6);
    assert!(page1.items[1].resident);
    assert_eq!(page1.items[2].seq, 5);
    assert!(!page1.items[2].resident);

    let page2 = engine
        .list_active_observations("ui-ctx", page1.next_before_seq, 5)
        .await
        .unwrap();
    // Active observations are 7..=2 (since @e1 is retired): page1 took 7,6,5; page2 takes 4,3,2
    assert_eq!(page2.items.len(), 3);
    assert!(!page2.has_more);
    assert_eq!(page2.items.iter().map(|i| i.seq).collect::<Vec<_>>(), vec![4, 3, 2]);

    // Verify keyset active-observation query uses primary key index
    let plan: Vec<String> = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT seq, id, turn, kind, tool_name, body, body_tokens, created_at
           FROM morphize_observations
           WHERE context_id = ? AND seq < ?
           ORDER BY seq DESC LIMIT ?"#,
    )
    .bind("ui-ctx")
    .bind(5i64)
    .bind(4i64)
    .fetch_all(engine.pool())
    .await
    .unwrap()
    .into_iter()
    .map(|r| r.get::<String, _>("detail"))
    .collect();
    assert!(
        plan.iter().any(|d| d.contains("SEARCH morphize_observations USING")),
        "expected indexed SEARCH for list_active_observations, got {plan:?}"
    );

    assert_eq!(engine.set_hard_token_limit("ui-ctx", None).await.unwrap(), None);
    assert_eq!(engine.get_hard_token_limit("ui-ctx").await.unwrap(), None);

    // Verify preview_projection renders context S-expr without mutating persisted latest_manifest_json.
    let before_manifest: Option<String> = sqlx::query_scalar(
        "SELECT latest_manifest_json FROM morphize_contexts WHERE context_id = ?",
    )
    .bind("ui-ctx")
    .fetch_one(engine.pool())
    .await
    .unwrap();
    let preview = engine
        .preview_projection(
            "ui-ctx",
            ProjectOptions {
                turn: 7,
                token_budget: 32_768,
                inbox_limit: 5,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(preview.rendered_sexpr.contains("(context (meta"));
    assert!(preview.rendered_sexpr.contains("(id f-1)"));
    assert_eq!(preview.manifest.resident_observation_count, 5);
    let after_manifest: Option<String> = sqlx::query_scalar(
        "SELECT latest_manifest_json FROM morphize_contexts WHERE context_id = ?",
    )
    .bind("ui-ctx")
    .fetch_one(engine.pool())
    .await
    .unwrap();
    assert_eq!(after_manifest, before_manifest);

    engine.close().await;
}
