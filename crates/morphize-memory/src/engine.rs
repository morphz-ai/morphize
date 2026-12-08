use crate::schema::{initialize_memory_schema, MemoryError, MemoryResult};
use crate::segment::{
    recall_match_preview, recall_phrase_request, segment_recall_terms, segment_recall_text,
    sqlite_fts_query, truncate_preview, RECALL_SEGMENTER,
};
use chrono::{DateTime, SecondsFormat, Utc};
use morphize_context::context_db_runtime::ContextDbRuntimeAdapter;
use morphize_context::context_state::MindState;
use morphize_context::context_store::{context_state_commitment, context_state_hash};
use morphize_context::model::{
    ContextChange, ContextPressure, ContextReferences, ContextViewManifest, HostStateSlot,
    ObservationKind, ObservationRecord, PressureLevel, ProjectOptions, ProjectedContext,
    EVENT_REFERENCE_PREFIX,
};
use morphize_context::render::{estimate_text_tokens, render_context};
use morphize_context::sexpr::SExpr;
use morphize_context::tx::{
    apply_context_transaction, finalize_eligible_retirements, parse_context_transaction,
    transaction_reference_candidates, FrameRetirementPolicy,
};
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool, Transaction};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

const DEFAULT_RECALL_LIMIT: usize = 10;
const MAX_RECALL_LIMIT: usize = 50;
const RECALL_PAGE_CHAR_BUDGET: usize = 24_000;
const RECALL_PREVIEW_CHARS: usize = 800;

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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextHead {
    pub context_id: String,
    pub mind_version: u64,
    pub state_hash: String,
    pub last_host_seq: i64,
    pub cognitive_tick: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestObservationInput {
    pub external_id: Option<String>,
    pub host_seq: Option<i64>,
    pub turn: u64,
    pub kind: ObservationKind,
    pub tool_name: Option<String>,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IngestedObservationItem {
    pub seq: u64,
    pub id: String,
    pub ref_alias: String,
    pub external_id: Option<String>,
    pub deduplicated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IngestReceipt {
    pub context_id: String,
    pub inserted_count: usize,
    pub deduplicated_count: usize,
    pub last_host_seq: i64,
    pub items: Vec<IngestedObservationItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TxCommitReceipt {
    pub status: String,
    pub context_id: String,
    pub requested_base_version: u64,
    pub new_version: u64,
    pub rebased: bool,
    pub state_hash: String,
    pub changes: Vec<ContextChange>,
    pub finalized_retirements: Vec<String>,
    pub receipt_sexpr: String,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RecallMode {
    #[default]
    Search,
    ById,
    Range,
    RetiredFrames,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RecallRequest {
    pub mode: RecallMode,
    pub query: Option<String>,
    pub ids: Vec<String>,
    pub from_seq: Option<u64>,
    pub to_seq: Option<u64>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
    pub include_resident: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecallHit {
    pub doc_kind: String,
    pub item_id: String,
    pub ref_alias: Option<String>,
    pub seq: u64,
    pub turn: u64,
    pub resident: bool,
    pub retired: bool,
    pub score: f64,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecallPage {
    pub mode: RecallMode,
    pub segmenter: String,
    pub hits: Vec<RecallHit>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub truncated_by_budget: bool,
    pub rendered_sexpr: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrameSummary {
    pub id: String,
    pub revision: u64,
    pub retired: bool,
    pub retiring: bool,
    pub protected: bool,
    pub sources: Vec<String>,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RelationSummary {
    pub subject: String,
    pub relation: String,
    pub object: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CheckpointSummary {
    pub id: String,
    pub created_version: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActiveObservationSummary {
    pub seq: u64,
    pub id: String,
    pub ref_alias: String,
    pub turn: u64,
    pub kind: ObservationKind,
    pub tool_name: Option<String>,
    pub body_tokens: u64,
    pub preview: String,
    pub resident: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActiveObservationPage {
    pub items: Vec<ActiveObservationSummary>,
    pub has_more: bool,
    pub next_before_seq: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextInspection {
    pub context_id: String,
    pub mind_version: u64,
    pub state_hash: String,
    pub last_host_seq: i64,
    pub cognitive_tick: u64,
    pub hard_token_limit: Option<usize>,
    pub total_observations: u64,
    pub retired_observations: u64,
    pub active_frames: usize,
    pub retired_frames: usize,
    pub retiring_frames: usize,
    pub protected_count: usize,
    pub frames: Vec<FrameSummary>,
    pub relations: Vec<RelationSummary>,
    pub checkpoints: Vec<CheckpointSummary>,
}

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub organizing_window_ticks: u64,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            organizing_window_ticks: 0,
        }
    }
}

#[derive(Clone)]
pub struct MorphizeEngine {
    pool: SqlitePool,
    context_db: ContextDbRuntimeAdapter,
    config: EngineConfig,
    context_locks: Arc<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
}

impl MorphizeEngine {
    pub async fn open(path: impl AsRef<Path>) -> MemoryResult<Self> {
        Self::open_with_config(path, EngineConfig::default()).await
    }

    pub async fn open_with_config(
        path: impl AsRef<Path>,
        config: EngineConfig,
    ) -> MemoryResult<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() && parent != Path::new("") {
                std::fs::create_dir_all(parent).map_err(|err| {
                    MemoryError::Invalid(format!(
                        "failed to create directory '{}': {err}",
                        parent.display()
                    ))
                })?;
            }
        }
        let max_connections = if path == Path::new(":memory:") { 1 } else { 8 };
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_secs(10));
        let pool = SqlitePoolOptions::new()
            .max_connections(max_connections)
            .max_lifetime(None)
            .idle_timeout(None)
            .connect_with(options)
            .await?;

        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        initialize_memory_schema(&mut tx).await?;
        tx.commit().await?;

        let context_db = ContextDbRuntimeAdapter::from_pool_uninitialized(pool.clone());
        Ok(Self {
            pool,
            context_db,
            config,
            context_locks: Arc::new(std::sync::Mutex::new(HashMap::new())),
        })
    }

    fn lock_for_context(&self, context_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .context_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .entry(context_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }

    pub async fn ensure_context(&self, context_id: &str) -> MemoryResult<ContextHead> {
        validate_context_id(context_id)?;
        let context_lock = self.lock_for_context(context_id);
        let _ctx_guard = context_lock.lock().await;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let head = self.ensure_context_in_tx(&mut tx, context_id).await?;
        tx.commit().await?;
        Ok(head)
    }

    async fn ensure_context_in_tx(
        &self,
        tx: &mut Transaction<'_, Sqlite>,
        context_id: &str,
    ) -> MemoryResult<ContextHead> {
        let now = Utc::now();
        let now_str = now.to_rfc3339_opts(SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT OR IGNORE INTO morphize_contexts
               (context_id, cognitive_tick, last_host_seq, latest_manifest_json, created_at, updated_at)
               VALUES (?, 0, -1, NULL, ?, ?)"#,
        )
        .bind(context_id)
        .bind(&now_str)
        .bind(&now_str)
        .execute(&mut **tx)
        .await?;

        let state_record = if let Some(existing) = self
            .context_db
            .load_context_state_in_transaction(tx, context_id)
            .await?
        {
            existing
        } else {
            let initial = MindState::default();
            let commitment =
                context_state_commitment(&initial).map_err(MemoryError::Invalid)?;
            self.context_db
                .install_context_state_for_agent_in_transaction(
                    tx,
                    context_id,
                    context_id,
                    &initial,
                    &commitment,
                    None,
                    now,
                )
                .await?
        };

        let meta_row = sqlx::query(
            "SELECT cognitive_tick, last_host_seq FROM morphize_contexts WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_one(&mut **tx)
        .await?;

        Ok(ContextHead {
            context_id: context_id.to_string(),
            mind_version: state_record.revision,
            state_hash: state_record.state_hash,
            last_host_seq: meta_row.get::<i64, _>("last_host_seq"),
            cognitive_tick: u64::try_from(meta_row.get::<i64, _>("cognitive_tick")).unwrap_or(0),
        })
    }

    pub async fn ingest_observations(
        &self,
        context_id: &str,
        inputs: Vec<IngestObservationInput>,
    ) -> MemoryResult<IngestReceipt> {
        validate_context_id(context_id)?;
        let context_lock = self.lock_for_context(context_id);
        let _ctx_guard = context_lock.lock().await;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let head = self.ensure_context_in_tx(&mut tx, context_id).await?;
        let mut max_host_seq = head.last_host_seq;

        let mut next_seq = sqlx::query_scalar::<_, i64>(
            "SELECT COALESCE(MAX(seq), 0) FROM morphize_observations WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_one(&mut *tx)
        .await? as u64;

        let mut inserted_count = 0usize;
        let mut deduplicated_count = 0usize;
        let mut items = Vec::with_capacity(inputs.len());
        let now_str = Utc::now().to_rfc3339_opts(SecondsFormat::Nanos, true);

        for input in inputs {
            if let Some(host_seq) = input.host_seq {
                if host_seq > max_host_seq {
                    max_host_seq = host_seq;
                }
            }
            if let Some(ext_id) = input.external_id.as_deref().filter(|s| !s.is_empty()) {
                if let Some(existing) = sqlx::query(
                    r#"SELECT seq, id, host_seq
                       FROM morphize_observations
                       WHERE context_id = ? AND external_id = ?"#,
                )
                .bind(context_id)
                .bind(ext_id)
                .fetch_optional(&mut *tx)
                .await?
                {
                    let seq = u64::try_from(existing.get::<i64, _>("seq")).unwrap_or(0);
                    let id: String = existing.get("id");
                    let prev_host_seq: Option<i64> = existing.get("host_seq");
                    if prev_host_seq.is_none() && input.host_seq.is_some() {
                        sqlx::query(
                            r#"UPDATE morphize_observations
                               SET host_seq = ?
                               WHERE context_id = ? AND seq = ?"#,
                        )
                        .bind(input.host_seq)
                        .bind(context_id)
                        .bind(i64::try_from(seq).unwrap_or(i64::MAX))
                        .execute(&mut *tx)
                        .await?;
                    }
                    deduplicated_count += 1;
                    items.push(IngestedObservationItem {
                        seq,
                        id,
                        ref_alias: format!("{EVENT_REFERENCE_PREFIX}{seq}"),
                        external_id: Some(ext_id.to_string()),
                        deduplicated: true,
                    });
                    continue;
                }
            }

            next_seq = next_seq
                .checked_add(1)
                .ok_or_else(|| MemoryError::Invalid("observation seq overflow".to_string()))?;
            let seq_i64 = i64::try_from(next_seq)
                .map_err(|_| MemoryError::Invalid("observation seq exceeds INTEGER".into()))?;
            let id = format!("obs-{next_seq}");
            let ref_alias = format!("{EVENT_REFERENCE_PREFIX}{next_seq}");
            let body_tokens = u64::try_from(estimate_text_tokens(&input.body)).unwrap_or(0);
            let turn_i64 = i64::try_from(input.turn).unwrap_or(i64::MAX);

            sqlx::query(
                r#"INSERT INTO morphize_observations
                   (context_id, seq, id, external_id, host_seq, turn, kind, tool_name, body, body_tokens, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
            )
            .bind(context_id)
            .bind(seq_i64)
            .bind(&id)
            .bind(input.external_id.as_deref())
            .bind(input.host_seq)
            .bind(turn_i64)
            .bind(input.kind.as_str())
            .bind(input.tool_name.as_deref())
            .bind(&input.body)
            .bind(i64::try_from(body_tokens).unwrap_or(i64::MAX))
            .bind(&now_str)
            .execute(&mut *tx)
            .await?;

            let doc_id = format!("{context_id}:obs:{id}");
            let fts_text = format!(
                "{} {} {}",
                id,
                ref_alias,
                segment_recall_text(&input.body)
            );
            upsert_recall_doc_in_tx(
                &mut tx,
                &doc_id,
                context_id,
                "event",
                &id,
                Some(&ref_alias),
                seq_i64,
                turn_i64,
                &input.body,
                &fts_text,
                &now_str,
            )
            .await?;

            inserted_count += 1;
            items.push(IngestedObservationItem {
                seq: next_seq,
                id,
                ref_alias,
                external_id: input.external_id,
                deduplicated: false,
            });
        }

        if max_host_seq != head.last_host_seq || inserted_count > 0 {
            sqlx::query(
                r#"UPDATE morphize_contexts
                   SET last_host_seq = MAX(last_host_seq, ?), updated_at = ?
                   WHERE context_id = ?"#,
            )
            .bind(max_host_seq)
            .bind(&now_str)
            .bind(context_id)
            .execute(&mut *tx)
            .await?;
        }

        tx.commit().await?;

        Ok(IngestReceipt {
            context_id: context_id.to_string(),
            inserted_count,
            deduplicated_count,
            last_host_seq: max_host_seq,
            items,
        })
    }

    pub async fn project(
        &self,
        context_id: &str,
        options: ProjectOptions,
    ) -> MemoryResult<ProjectedContext> {
        validate_context_id(context_id)?;
        let context_lock = self.lock_for_context(context_id);
        let _ctx_guard = context_lock.lock().await;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let projected = self
            .compute_projection_in_tx(&mut tx, context_id, options, true)
            .await?;
        tx.commit().await?;
        Ok(projected)
    }

    pub async fn evaluate_pressure(
        &self,
        context_id: &str,
        options: ProjectOptions,
    ) -> MemoryResult<ContextPressure> {
        Ok(self.preview_projection(context_id, options).await?.pressure)
    }

    pub async fn preview_projection(
        &self,
        context_id: &str,
        options: ProjectOptions,
    ) -> MemoryResult<ProjectedContext> {
        validate_context_id(context_id)?;
        let context_lock = self.lock_for_context(context_id);
        let _ctx_guard = context_lock.lock().await;
        let mut tx = self.pool.begin().await?;
        let projected = self
            .compute_projection_in_tx(&mut tx, context_id, options, false)
            .await?;
        tx.commit().await?;
        Ok(projected)
    }

    async fn compute_projection_in_tx(
        &self,
        tx: &mut Transaction<'_, Sqlite>,
        context_id: &str,
        mut options: ProjectOptions,
        persist_state: bool,
    ) -> MemoryResult<ProjectedContext> {
        let head = self.ensure_context_in_tx(tx, context_id).await?;

        let state_record = self
            .context_db
            .load_context_state_in_transaction(tx, context_id)
            .await?
            .ok_or_else(|| MemoryError::NotFound(format!("Context '{context_id}'")))?;
        let state = state_record.state;

        let total_observations = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM morphize_observations WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_one(&mut **tx)
        .await? as u64;

        let frame_ids: HashSet<&str> = state.frames.iter().map(|f| f.id.as_str()).collect();
        let retired_obs_ids: Vec<&String> = state
            .retired
            .iter()
            .filter(|id| !frame_ids.contains(id.as_str()))
            .collect();
        let retired_observation_count = u64::try_from(retired_obs_ids.len()).unwrap_or(0);

        let mut sum_qb = QueryBuilder::<Sqlite>::new(
            "SELECT COALESCE(SUM(body_tokens), 0) FROM morphize_observations WHERE context_id = ",
        );
        sum_qb.push_bind(context_id);
        if !retired_obs_ids.is_empty() {
            sum_qb.push(" AND id NOT IN (SELECT value FROM json_each(");
            sum_qb.push_bind(serde_json::to_string(&retired_obs_ids)?);
            sum_qb.push("))");
        }
        let active_obs_tokens_i64: i64 = sum_qb.build_query_scalar().fetch_one(&mut **tx).await?;
        let active_obs_tokens = usize::try_from(active_obs_tokens_i64.max(0)).unwrap_or(usize::MAX);
        options.total_active_observation_tokens = Some(active_obs_tokens);

        let fetch_limit = i64::try_from((options.inbox_limit.saturating_add(16)).clamp(16, 256))
            .unwrap_or(256);

        let mut qb = QueryBuilder::<Sqlite>::new(
            r#"SELECT seq, id, external_id, host_seq, turn, kind, tool_name, body, body_tokens, created_at
               FROM morphize_observations
               WHERE context_id = "#,
        );
        qb.push_bind(context_id);
        if !retired_obs_ids.is_empty() {
            qb.push(" AND id NOT IN (SELECT value FROM json_each(");
            qb.push_bind(serde_json::to_string(&retired_obs_ids)?);
            qb.push("))");
        }
        qb.push(" ORDER BY seq DESC LIMIT ");
        qb.push_bind(fetch_limit);

        let rows = qb.build().fetch_all(&mut **tx).await?;
        let mut observations = Vec::with_capacity(rows.len());
        let mut seen_ids = HashSet::with_capacity(rows.len());
        for row in &rows {
            let record = observation_from_row(row)?;
            seen_ids.insert(record.id.clone());
            observations.push(record);
        }

        // Ensure current_turn_pointer_ids are always present even if inbox_limit is small.
        let missing_pointers: Vec<String> = options
            .current_turn_pointer_ids
            .iter()
            .filter(|id| !seen_ids.contains(*id) && !state.retired.contains(*id))
            .cloned()
            .collect();
        if !missing_pointers.is_empty() {
            let ptr_rows = sqlx::query(
                r#"SELECT seq, id, external_id, host_seq, turn, kind, tool_name, body, body_tokens, created_at
                   FROM morphize_observations
                   WHERE context_id = ? AND id IN (SELECT value FROM json_each(?))"#,
            )
            .bind(context_id)
            .bind(serde_json::to_string(&missing_pointers)?)
            .fetch_all(&mut **tx)
            .await?;
            for row in &ptr_rows {
                let record = observation_from_row(row)?;
                observations.push(record);
            }
        }

        // Build ContextReferences for resident observations plus any obs-N cited by active frames/relations.
        let mut refs = ContextReferences::from_observations(&observations);
        for frame in &state.frames {
            for src in &frame.sources {
                if let Some(seq) = parse_obs_id_seq(src) {
                    refs.insert(seq, src.clone());
                }
            }
        }
        for rel in &state.relations {
            if let Some(seq) = parse_obs_id_seq(&rel.subject) {
                refs.insert(seq, rel.subject.clone());
            }
            if let Some(seq) = parse_obs_id_seq(&rel.object) {
                refs.insert(seq, rel.object.clone());
            }
        }

        let mut projected = render_context(
            context_id,
            &state,
            &head.state_hash,
            &observations,
            total_observations,
            retired_observation_count,
            &refs,
            &options,
        );

        // If Critical pressure has non-resident active observations older than the loaded tail,
        // pull up to `fetch_limit` oldest unretired observations via primary-key index so bounded
        // critical-maintenance slicing preserves chronological oldest-first ordering.
        if projected.pressure.level == PressureLevel::Critical
            && projected.manifest.non_resident_observation_count > 0
        {
            if let Some(min_loaded_seq) = observations.iter().map(|o| o.seq).min() {
                let mut oldest_qb = QueryBuilder::<Sqlite>::new(
                    r#"SELECT seq, id, external_id, host_seq, turn, kind, tool_name, body, body_tokens, created_at
                       FROM morphize_observations
                       WHERE context_id = "#,
                );
                oldest_qb.push_bind(context_id);
                oldest_qb.push(" AND seq < ");
                oldest_qb.push_bind(i64::try_from(min_loaded_seq).unwrap_or(i64::MAX));
                if !retired_obs_ids.is_empty() {
                    oldest_qb.push(" AND id NOT IN (SELECT value FROM json_each(");
                    oldest_qb.push_bind(serde_json::to_string(&retired_obs_ids)?);
                    oldest_qb.push("))");
                }
                oldest_qb.push(" ORDER BY seq ASC LIMIT ");
                oldest_qb.push_bind(fetch_limit);
                let older_candidates = oldest_qb.build().fetch_all(&mut **tx).await?;
                let mut added_older = false;
                for row in older_candidates {
                    let record = observation_from_row(&row)?;
                    if seen_ids.insert(record.id.clone()) {
                        refs.insert(record.seq, record.id.clone());
                        observations.push(record);
                        added_older = true;
                    }
                }
                if added_older {
                    projected = render_context(
                        context_id,
                        &state,
                        &head.state_hash,
                        &observations,
                        total_observations,
                        retired_observation_count,
                        &refs,
                        &options,
                    );
                }
            }
        }

        if persist_state {
            let manifest_json = serde_json::to_string(&projected.manifest)?;
            let now_str = Utc::now().to_rfc3339_opts(SecondsFormat::Nanos, true);
            sqlx::query(
                r#"UPDATE morphize_contexts
                   SET latest_manifest_json = ?,
                       updated_at = ?
                   WHERE context_id = ?"#,
            )
            .bind(manifest_json)
            .bind(now_str)
            .bind(context_id)
            .execute(&mut **tx)
            .await?;
        }

        Ok(projected)
    }

    pub async fn apply_context_tx(
        &self,
        context_id: &str,
        tx_sexpr: &str,
    ) -> MemoryResult<TxCommitReceipt> {
        validate_context_id(context_id)?;
        let context_lock = self.lock_for_context(context_id);
        let _ctx_guard = context_lock.lock().await;
        let parsed = parse_context_transaction(tx_sexpr).map_err(MemoryError::Invalid)?;
        let candidates =
            transaction_reference_candidates(&parsed).map_err(MemoryError::Invalid)?;

        let mut requested_seqs = Vec::new();
        let mut requested_obs_ids = Vec::new();
        for cand in &candidates {
            if let Some(seq) = ContextReferences::parse_alias_seq(cand) {
                requested_seqs.push(i64::try_from(seq).unwrap_or(i64::MAX));
            } else if let Some(seq) = parse_obs_id_seq(cand) {
                requested_seqs.push(i64::try_from(seq).unwrap_or(i64::MAX));
                requested_obs_ids.push(cand.clone());
            }
        }

        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let head = self.ensure_context_in_tx(&mut tx, context_id).await?;
        let state_record = self
            .context_db
            .load_context_state_in_transaction(&mut tx, context_id)
            .await?
            .ok_or_else(|| MemoryError::NotFound(format!("Context '{context_id}'")))?;

        let mut refs = ContextReferences::default();
        let mut known_obs_ids = HashSet::new();
        if !requested_seqs.is_empty() {
            let obs_rows = sqlx::query(
                r#"SELECT seq, id
                   FROM morphize_observations
                   WHERE context_id = ? AND seq IN (SELECT value FROM json_each(?))"#,
            )
            .bind(context_id)
            .bind(serde_json::to_string(&requested_seqs)?)
            .fetch_all(&mut *tx)
            .await?;
            for row in obs_rows {
                let seq = u64::try_from(row.get::<i64, _>("seq")).unwrap_or(0);
                let id: String = row.get("id");
                refs.insert(seq, id.clone());
                known_obs_ids.insert(id);
            }
        }
        for frame in &state_record.state.frames {
            for src in &frame.sources {
                if let Some(seq) = parse_obs_id_seq(src) {
                    refs.insert(seq, src.clone());
                }
            }
        }

        let next_tick = head.cognitive_tick.saturating_add(1);
        let policy = if self.config.organizing_window_ticks > 0 {
            FrameRetirementPolicy::cognitive(next_tick, self.config.organizing_window_ticks)
        } else {
            FrameRetirementPolicy::immediate()
        };

        let result = apply_context_transaction(
            context_id,
            &state_record.state,
            &state_record.state_hash,
            tx_sexpr,
            &refs,
            &known_obs_ids,
            policy,
        )
        .map_err(|msg| {
            if msg.contains("conflict") || msg.contains("Conflict") {
                MemoryError::Conflict(msg)
            } else {
                MemoryError::Invalid(msg)
            }
        })?;

        let tx_event_id = format!(
            "ctx-tx-{}-v{}",
            context_id, result.next_state.version
        );
        let now = Utc::now();
        let now_str = now.to_rfc3339_opts(SecondsFormat::Nanos, true);

        self.context_db
            .apply_mutation_plan_in_transaction(
                &mut tx,
                &result.plan,
                &result.next_state,
                &result.commitment,
                &tx_event_id,
                now,
            )
            .await?;

        // Sync touched frames to Recall FTS index in the same SQLite transaction.
        let touched_frame_ids: BTreeSet<&str> = result
            .changes
            .iter()
            .filter(|c| matches!(c.operation.as_str(), "create" | "derive" | "revise" | "rollback"))
            .map(|c| c.target.as_str())
            .collect();
        let has_rollback = result.changes.iter().any(|c| c.operation == "rollback");
        if has_rollback {
            for frame in &result.next_state.frames {
                index_frame_recall_in_tx(
                    &mut tx,
                    context_id,
                    frame,
                    &refs,
                    &now_str,
                )
                .await?;
            }
        } else {
            for frame in &result.next_state.frames {
                if touched_frame_ids.contains(frame.id.as_str()) {
                    index_frame_recall_in_tx(&mut tx, context_id, frame, &refs, &now_str)
                        .await?;
                }
            }
        }

        let mut finalized_retirements = Vec::new();
        let mut final_version = result.next_state.version;
        let mut final_hash = result.commitment.state_hash().to_string();

        if let Some(fin) = finalize_eligible_retirements(
            context_id,
            &result.next_state,
            &final_hash,
            next_tick,
        )
        .map_err(MemoryError::Invalid)?
        {
            let fin_event_id = format!("ctx-fin-{context_id}-v{}", fin.next_state.version);
            self.context_db
                .apply_mutation_plan_in_transaction(
                    &mut tx,
                    &fin.plan,
                    &fin.next_state,
                    &fin.commitment,
                    &fin_event_id,
                    now,
                )
                .await?;
            final_version = fin.next_state.version;
            final_hash = fin.commitment.state_hash().to_string();
            finalized_retirements = fin.changes.into_iter().map(|c| c.target).collect();
        }

        sqlx::query(
            r#"UPDATE morphize_contexts
               SET cognitive_tick = ?,
                   updated_at = ?
               WHERE context_id = ?"#,
        )
        .bind(i64::try_from(next_tick).unwrap_or(i64::MAX))
        .bind(&now_str)
        .bind(context_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;

        let change_exprs: Vec<SExpr> = result
            .changes
            .iter()
            .map(|c| {
                let mut fields = vec![atom(&c.operation), atom(&c.target)];
                if let Some(detail) = &c.detail {
                    fields.push(atom(detail));
                }
                SExpr::List(fields)
            })
            .collect();
        let receipt_sexpr = list(
            "tx-result",
            vec![
                pair("status", atom("committed")),
                pair("base-version", atom(result.requested_base_version)),
                pair("new-version", atom(final_version)),
                pair("rebased", atom(result.rebased)),
                pair("state-hash", atom(&final_hash)),
                list("changes", change_exprs),
            ],
        )
        .to_string();

        Ok(TxCommitReceipt {
            status: "committed".to_string(),
            context_id: context_id.to_string(),
            requested_base_version: result.requested_base_version,
            new_version: final_version,
            rebased: result.rebased,
            state_hash: final_hash,
            changes: result.changes,
            finalized_retirements,
            receipt_sexpr,
        })
    }

    pub async fn recall(&self, context_id: &str, req: RecallRequest) -> MemoryResult<RecallPage> {
        validate_context_id(context_id)?;
        let limit = req
            .limit
            .unwrap_or(DEFAULT_RECALL_LIMIT)
            .clamp(1, MAX_RECALL_LIMIT);
        let candidate_limit = (limit.saturating_mul(6)).clamp(32, 256);

        let mut tx = self.pool.begin().await?;
        let state_record = self
            .context_db
            .load_context_state_in_transaction(&mut tx, context_id)
            .await?;
        let state = state_record.map(|r| r.state).unwrap_or_default();

        let manifest_json: Option<Option<String>> = sqlx::query_scalar(
            "SELECT latest_manifest_json FROM morphize_contexts WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_optional(&mut *tx)
        .await?;
        let manifest: Option<ContextViewManifest> = manifest_json
            .flatten()
            .and_then(|json| serde_json::from_str(&json).ok());

        let (resident_obs, resident_frames): (HashSet<String>, HashSet<String>) =
            if let Some(m) = manifest {
                (
                    m.resident_observation_ids.into_iter().collect(),
                    m.resident_frame_ids.into_iter().collect(),
                )
            } else {
                (
                    HashSet::new(),
                    state
                        .frames
                        .iter()
                        .filter(|f| !state.retired.contains(&f.id))
                        .map(|f| f.id.clone())
                        .collect(),
                )
            };

        let offset: usize = req
            .cursor
            .as_deref()
            .and_then(|c| c.parse::<usize>().ok())
            .unwrap_or(0);

        let mut all_hits: Vec<RecallHit> = Vec::new();
        let mut has_more = false;

        match req.mode {
            RecallMode::ById => {
                let mut seqs = Vec::new();
                let mut obs_ids = Vec::new();
                let mut frame_ids = BTreeSet::new();
                for raw in &req.ids {
                    let trimmed = raw.trim();
                    if let Some(seq) = ContextReferences::parse_alias_seq(trimmed) {
                        seqs.push(i64::try_from(seq).unwrap_or(i64::MAX));
                    } else if let Some(seq) = parse_obs_id_seq(trimmed) {
                        seqs.push(i64::try_from(seq).unwrap_or(i64::MAX));
                        obs_ids.push(trimmed.to_string());
                    } else if !trimmed.is_empty() {
                        frame_ids.insert(trimmed.to_string());
                        obs_ids.push(trimmed.to_string());
                    }
                }
                if !seqs.is_empty() || !obs_ids.is_empty() {
                    let obs_rows = sqlx::query(
                        r#"SELECT seq, id, turn, body
                           FROM morphize_observations
                           WHERE context_id = ?
                             AND (seq IN (SELECT value FROM json_each(?))
                                  OR id IN (SELECT value FROM json_each(?)))
                           ORDER BY seq ASC
                           LIMIT ?"#,
                    )
                    .bind(context_id)
                    .bind(serde_json::to_string(&seqs)?)
                    .bind(serde_json::to_string(&obs_ids)?)
                    .bind(i64::try_from(limit).unwrap_or(10))
                    .fetch_all(&mut *tx)
                    .await?;
                    for row in obs_rows {
                        let seq = u64::try_from(row.get::<i64, _>("seq")).unwrap_or(0);
                        let id: String = row.get("id");
                        let turn = u64::try_from(row.get::<i64, _>("turn")).unwrap_or(0);
                        let body: String = row.get("body");
                        all_hits.push(RecallHit {
                            doc_kind: "event".to_string(),
                            ref_alias: Some(format!("{EVENT_REFERENCE_PREFIX}{seq}")),
                            resident: resident_obs.contains(&id),
                            retired: state.retired.contains(&id),
                            item_id: id,
                            seq,
                            turn,
                            score: 1000.0,
                            preview: truncate_preview(&body, RECALL_PREVIEW_CHARS),
                        });
                    }
                }
                for frame in &state.frames {
                    if frame_ids.contains(&frame.id) {
                        all_hits.push(RecallHit {
                            doc_kind: "frame".to_string(),
                            ref_alias: None,
                            resident: resident_frames.contains(&frame.id),
                            retired: state.retired.contains(&frame.id),
                            item_id: frame.id.clone(),
                            seq: frame.updated_version,
                            turn: 0,
                            score: 1000.0,
                            preview: truncate_preview(&frame.body, RECALL_PREVIEW_CHARS),
                        });
                    }
                }
            }
            RecallMode::Range => {
                let from_seq = req.from_seq.unwrap_or(1);
                let to_seq = req.to_seq.unwrap_or(from_seq.saturating_add(limit as u64));
                let rows = sqlx::query(
                    r#"SELECT seq, id, turn, body
                       FROM morphize_observations
                       WHERE context_id = ? AND seq >= ? AND seq <= ?
                       ORDER BY seq ASC
                       LIMIT ? OFFSET ?"#,
                )
                .bind(context_id)
                .bind(i64::try_from(from_seq).unwrap_or(0))
                .bind(i64::try_from(to_seq).unwrap_or(i64::MAX))
                .bind(i64::try_from(limit + 1).unwrap_or(51))
                .bind(i64::try_from(offset).unwrap_or(0))
                .fetch_all(&mut *tx)
                .await?;
                if rows.len() > limit {
                    has_more = true;
                }
                for row in rows.into_iter().take(limit) {
                    let seq = u64::try_from(row.get::<i64, _>("seq")).unwrap_or(0);
                    let id: String = row.get("id");
                    let turn = u64::try_from(row.get::<i64, _>("turn")).unwrap_or(0);
                    let body: String = row.get("body");
                    let is_res = resident_obs.contains(&id);
                    if !req.include_resident && is_res {
                        continue;
                    }
                    all_hits.push(RecallHit {
                        doc_kind: "event".to_string(),
                        ref_alias: Some(format!("{EVENT_REFERENCE_PREFIX}{seq}")),
                        resident: is_res,
                        retired: state.retired.contains(&id),
                        item_id: id,
                        seq,
                        turn,
                        score: 1.0,
                        preview: truncate_preview(&body, RECALL_PREVIEW_CHARS),
                    });
                }
            }
            RecallMode::RetiredFrames => {
                let retired_frames: Vec<_> = state
                    .frames
                    .iter()
                    .filter(|f| state.retired.contains(&f.id))
                    .collect();
                let slice = retired_frames.iter().skip(offset).take(limit + 1);
                let mut taken = Vec::new();
                for frame in slice {
                    taken.push(frame);
                }
                if taken.len() > limit {
                    has_more = true;
                    taken.pop();
                }
                for frame in taken {
                    all_hits.push(RecallHit {
                        doc_kind: "frame".to_string(),
                        ref_alias: None,
                        resident: false,
                        retired: true,
                        item_id: frame.id.clone(),
                        seq: frame.updated_version,
                        turn: 0,
                        score: 1.0,
                        preview: truncate_preview(&frame.body, RECALL_PREVIEW_CHARS),
                    });
                }
            }
            RecallMode::Search => {
                let raw_query = req.query.as_deref().map(str::trim).unwrap_or("");
                let (stripped, phrase) = recall_phrase_request(raw_query);
                let terms = segment_recall_terms(stripped);

                let rows = if !terms.is_empty() {
                    let fts_expr = sqlite_fts_query(&terms, phrase);
                    let mut qb = QueryBuilder::<Sqlite>::new(
                        r#"SELECT d.doc_kind, d.item_id, d.ref_alias, d.seq, d.turn, d.raw_body, d.segmented_body
                           FROM morphize_recall_fts
                           JOIN morphize_recall_docs d ON d.fts_rowid = morphize_recall_fts.rowid
                           WHERE morphize_recall_fts MATCH "#,
                    );
                    qb.push_bind(fts_expr);
                    qb.push(" AND d.context_id = ");
                    qb.push_bind(context_id);
                    if !req.include_resident {
                        if !resident_obs.is_empty() {
                            let obs_vec: Vec<&String> = resident_obs.iter().collect();
                            qb.push(" AND NOT (d.doc_kind = 'event' AND d.item_id IN (SELECT value FROM json_each(");
                            qb.push_bind(serde_json::to_string(&obs_vec)?);
                            qb.push(")))");
                        }
                        if !resident_frames.is_empty() {
                            let frame_vec: Vec<&String> = resident_frames.iter().collect();
                            qb.push(" AND NOT (d.doc_kind = 'frame' AND d.item_id IN (SELECT value FROM json_each(");
                            qb.push_bind(serde_json::to_string(&frame_vec)?);
                            qb.push(")))");
                        }
                    }
                    qb.push(" ORDER BY d.seq DESC, d.doc_id ASC LIMIT ");
                    qb.push_bind(i64::try_from(candidate_limit).unwrap_or(128));
                    qb.build().fetch_all(&mut *tx).await?
                } else {
                    let mut qb = QueryBuilder::<Sqlite>::new(
                        r#"SELECT d.doc_kind, d.item_id, d.ref_alias, d.seq, d.turn, d.raw_body, d.segmented_body
                           FROM morphize_recall_docs d INDEXED BY idx_morphize_recall_docs_seq
                           WHERE d.context_id = "#,
                    );
                    qb.push_bind(context_id);
                    if !req.include_resident {
                        if !resident_obs.is_empty() {
                            let obs_vec: Vec<&String> = resident_obs.iter().collect();
                            qb.push(" AND NOT (d.doc_kind = 'event' AND d.item_id IN (SELECT value FROM json_each(");
                            qb.push_bind(serde_json::to_string(&obs_vec)?);
                            qb.push(")))");
                        }
                        if !resident_frames.is_empty() {
                            let frame_vec: Vec<&String> = resident_frames.iter().collect();
                            qb.push(" AND NOT (d.doc_kind = 'frame' AND d.item_id IN (SELECT value FROM json_each(");
                            qb.push_bind(serde_json::to_string(&frame_vec)?);
                            qb.push(")))");
                        }
                    }
                    qb.push(" ORDER BY d.seq DESC, d.doc_id ASC LIMIT ");
                    qb.push_bind(i64::try_from(candidate_limit).unwrap_or(128));
                    qb.build().fetch_all(&mut *tx).await?
                };

                let mut scored: Vec<RecallHit> = rows
                    .into_iter()
                    .map(|row| {
                        let doc_kind: String = row.get("doc_kind");
                        let item_id: String = row.get("item_id");
                        let ref_alias: Option<String> = row.get("ref_alias");
                        let seq = u64::try_from(row.get::<i64, _>("seq")).unwrap_or(0);
                        let turn = u64::try_from(row.get::<i64, _>("turn")).unwrap_or(0);
                        let raw_body: String = row.get("raw_body");
                        let seg_body: String = row.get("segmented_body");
                        let resident = if doc_kind == "frame" {
                            resident_frames.contains(&item_id)
                        } else {
                            resident_obs.contains(&item_id)
                        };
                        let retired = state.retired.contains(&item_id);
                        let score = score_candidate(&item_id, &seg_body, &terms, raw_query);
                        let preview = recall_match_preview(&raw_body, &terms, RECALL_PREVIEW_CHARS);
                        RecallHit {
                            doc_kind,
                            item_id,
                            ref_alias,
                            seq,
                            turn,
                            resident,
                            retired,
                            score,
                            preview,
                        }
                    })
                    .collect();

                scored.sort_by(|a, b| {
                    b.score
                        .partial_cmp(&a.score)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| b.seq.cmp(&a.seq))
                        .then_with(|| a.item_id.cmp(&b.item_id))
                });

                let remaining: Vec<RecallHit> = scored.into_iter().skip(offset).collect();
                if remaining.len() > limit {
                    has_more = true;
                }
                all_hits = remaining.into_iter().take(limit).collect();
            }
        }

        tx.commit().await?;

        let mut bounded_hits = Vec::with_capacity(all_hits.len());
        let mut total_chars = 0usize;
        let mut truncated_by_budget = false;
        for hit in all_hits {
            let cost = hit.preview.len() + hit.item_id.len() + 64;
            if !bounded_hits.is_empty() && total_chars.saturating_add(cost) > RECALL_PAGE_CHAR_BUDGET
            {
                truncated_by_budget = true;
                has_more = true;
                break;
            }
            total_chars = total_chars.saturating_add(cost);
            bounded_hits.push(hit);
        }

        let next_cursor = if has_more {
            Some((offset + bounded_hits.len()).to_string())
        } else {
            None
        };

        let hit_exprs: Vec<SExpr> = bounded_hits
            .iter()
            .map(|hit| {
                let mut fields = vec![
                    pair("kind", atom(&hit.doc_kind)),
                    pair("id", atom(&hit.item_id)),
                ];
                if let Some(alias) = &hit.ref_alias {
                    fields.push(pair("ref", atom(alias)));
                }
                fields.push(pair("seq", atom(hit.seq)));
                fields.push(pair("resident", atom(hit.resident)));
                fields.push(pair("retired", atom(hit.retired)));
                fields.push(pair("preview", atom(&hit.preview)));
                list("hit", fields)
            })
            .collect();

        let mut page_fields = vec![
            pair("count", atom(bounded_hits.len())),
            pair("has-more", atom(has_more)),
            list("hits", hit_exprs),
        ];
        if let Some(cursor) = &next_cursor {
            page_fields.push(pair("next-cursor", atom(cursor)));
        }
        let rendered_sexpr = list("recall-result", page_fields).to_string();

        Ok(RecallPage {
            mode: req.mode,
            segmenter: RECALL_SEGMENTER.to_string(),
            hits: bounded_hits,
            next_cursor,
            has_more,
            truncated_by_budget,
            rendered_sexpr,
        })
    }

    pub async fn get_hard_token_limit(&self, context_id: &str) -> MemoryResult<Option<usize>> {
        validate_context_id(context_id)?;
        let raw: Option<Option<i64>> = sqlx::query_scalar(
            "SELECT hard_token_limit FROM morphize_contexts WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(raw
            .flatten()
            .filter(|v| *v > 0)
            .and_then(|v| usize::try_from(v).ok()))
    }

    pub async fn set_hard_token_limit(
        &self,
        context_id: &str,
        hard_token_limit: Option<usize>,
    ) -> MemoryResult<Option<usize>> {
        validate_context_id(context_id)?;
        if let Some(limit) = hard_token_limit {
            if limit < 1_024 {
                return Err(MemoryError::Invalid(format!(
                    "hard_token_limit must be >= 1024 tokens, got {limit}"
                )));
            }
        }
        let context_lock = self.lock_for_context(context_id);
        let _ctx_guard = context_lock.lock().await;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let _ = self.ensure_context_in_tx(&mut tx, context_id).await?;
        let now_str = Utc::now().to_rfc3339_opts(SecondsFormat::Nanos, true);
        let bound_limit = hard_token_limit.map(|v| i64::try_from(v).unwrap_or(i64::MAX));
        sqlx::query(
            r#"UPDATE morphize_contexts
               SET hard_token_limit = ?,
                   updated_at = ?
               WHERE context_id = ?"#,
        )
        .bind(bound_limit)
        .bind(&now_str)
        .bind(context_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(hard_token_limit)
    }

    pub async fn list_active_observations(
        &self,
        context_id: &str,
        before_seq: Option<u64>,
        limit: usize,
    ) -> MemoryResult<ActiveObservationPage> {
        validate_context_id(context_id)?;
        let page_limit = limit.clamp(1, 50);
        let mut tx = self.pool.begin().await?;
        let _head = self.ensure_context_in_tx(&mut tx, context_id).await?;
        let manifest_raw: Option<Option<String>> = sqlx::query_scalar(
            "SELECT latest_manifest_json FROM morphize_contexts WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_optional(&mut *tx)
        .await?;
        let resident_ids: BTreeSet<String> = manifest_raw
            .flatten()
            .and_then(|json| serde_json::from_str::<ContextViewManifest>(&json).ok())
            .map(|m| m.resident_observation_ids)
            .unwrap_or_default();
        let state_record = self
            .context_db
            .load_context_state_in_transaction(&mut tx, context_id)
            .await?
            .ok_or_else(|| MemoryError::NotFound(format!("Context '{context_id}'")))?;
        let state = state_record.state;
        let frame_ids: HashSet<&str> = state.frames.iter().map(|f| f.id.as_str()).collect();
        let retired_obs_ids: Vec<&String> = state
            .retired
            .iter()
            .filter(|id| !frame_ids.contains(id.as_str()))
            .collect();

        let mut qb = QueryBuilder::<Sqlite>::new(
            r#"SELECT seq, id, turn, kind, tool_name, body, body_tokens, created_at
               FROM morphize_observations
               WHERE context_id = "#,
        );
        qb.push_bind(context_id);
        if let Some(cursor_seq) = before_seq {
            qb.push(" AND seq < ");
            qb.push_bind(i64::try_from(cursor_seq).unwrap_or(i64::MAX));
        }
        if !retired_obs_ids.is_empty() {
            qb.push(" AND id NOT IN (SELECT value FROM json_each(");
            qb.push_bind(serde_json::to_string(&retired_obs_ids)?);
            qb.push("))");
        }
        qb.push(" ORDER BY seq DESC LIMIT ");
        qb.push_bind(i64::try_from(page_limit + 1).unwrap_or(51));

        let rows = qb.build().fetch_all(&mut *tx).await?;
        tx.commit().await?;

        let has_more = rows.len() > page_limit;
        let mut items = Vec::with_capacity(rows.len().min(page_limit));
        for row in rows.into_iter().take(page_limit) {
            let seq = u64::try_from(row.get::<i64, _>("seq")).unwrap_or(0);
            let id: String = row.get("id");
            let turn = u64::try_from(row.get::<i64, _>("turn")).unwrap_or(0);
            let kind_raw: String = row.get("kind");
            let kind =
                ObservationKind::from_storage(&kind_raw).map_err(MemoryError::Invalid)?;
            let tool_name: Option<String> = row.get("tool_name");
            let body: String = row.get("body");
            let body_tokens = u64::try_from(row.get::<i64, _>("body_tokens").max(0)).unwrap_or(0);
            let created_at: String = row.get("created_at");
            items.push(ActiveObservationSummary {
                seq,
                ref_alias: format!("{EVENT_REFERENCE_PREFIX}{seq}"),
                resident: resident_ids.contains(&id),
                id,
                turn,
                kind,
                tool_name,
                body_tokens,
                preview: truncate_preview(&body, 220),
                created_at,
            });
        }
        let next_before_seq = if has_more {
            items.last().map(|item| item.seq)
        } else {
            None
        };
        Ok(ActiveObservationPage {
            items,
            has_more,
            next_before_seq,
        })
    }

    pub async fn inspect(&self, context_id: &str) -> MemoryResult<ContextInspection> {
        validate_context_id(context_id)?;
        let mut tx = self.pool.begin().await?;
        let head = self.ensure_context_in_tx(&mut tx, context_id).await?;
        let hard_limit_raw: Option<Option<i64>> = sqlx::query_scalar(
            "SELECT hard_token_limit FROM morphize_contexts WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_optional(&mut *tx)
        .await?;
        let state_record = self
            .context_db
            .load_context_state_in_transaction(&mut tx, context_id)
            .await?
            .ok_or_else(|| MemoryError::NotFound(format!("Context '{context_id}'")))?;
        let total_observations = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM morphize_observations WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_one(&mut *tx)
        .await? as u64;
        tx.commit().await?;

        let state = state_record.state;
        let state_hash = context_state_hash(&state).map_err(MemoryError::Invalid)?;
        let frame_ids: HashSet<&str> = state.frames.iter().map(|f| f.id.as_str()).collect();
        let retired_observations = state
            .retired
            .iter()
            .filter(|id| !frame_ids.contains(id.as_str()))
            .count() as u64;
        let active_frames = state
            .frames
            .iter()
            .filter(|f| !state.retired.contains(&f.id))
            .count();
        let retired_frames = state
            .frames
            .iter()
            .filter(|f| state.retired.contains(&f.id))
            .count();
        let frames = state
            .frames
            .iter()
            .map(|f| FrameSummary {
                id: f.id.clone(),
                revision: f.revision,
                retired: state.retired.contains(&f.id),
                retiring: state.retiring.contains_key(&f.id),
                protected: state.protected.contains(&f.id),
                sources: f.sources.clone(),
                body: f.body.clone(),
            })
            .collect();
        let relations = state
            .relations
            .iter()
            .map(|r| RelationSummary {
                subject: r.subject.clone(),
                relation: r.relation.clone(),
                object: r.object.clone(),
            })
            .collect();
        let checkpoints = state
            .checkpoints
            .iter()
            .map(|c| CheckpointSummary {
                id: c.id.clone(),
                created_version: c.created_version,
            })
            .collect();
        let hard_token_limit = hard_limit_raw
            .flatten()
            .filter(|v| *v > 0)
            .and_then(|v| usize::try_from(v).ok());

        Ok(ContextInspection {
            context_id: context_id.to_string(),
            mind_version: state.version,
            state_hash,
            last_host_seq: head.last_host_seq,
            cognitive_tick: head.cognitive_tick,
            hard_token_limit,
            total_observations,
            retired_observations,
            active_frames,
            retired_frames,
            retiring_frames: state.retiring.len(),
            protected_count: state.protected.len(),
            frames,
            relations,
            checkpoints,
        })
    }
}

async fn upsert_recall_doc_in_tx(
    tx: &mut Transaction<'_, Sqlite>,
    doc_id: &str,
    context_id: &str,
    doc_kind: &str,
    item_id: &str,
    ref_alias: Option<&str>,
    seq: i64,
    turn: i64,
    raw_body: &str,
    segmented_body: &str,
    updated_at: &str,
) -> MemoryResult<()> {
    if let Some(old_rowid) = sqlx::query_scalar::<_, Option<i64>>(
        "SELECT fts_rowid FROM morphize_recall_docs WHERE doc_id = ?",
    )
    .bind(doc_id)
    .fetch_optional(&mut **tx)
    .await?
    .flatten()
    {
        sqlx::query("DELETE FROM morphize_recall_fts WHERE rowid = ?")
            .bind(old_rowid)
            .execute(&mut **tx)
            .await?;
    }

    let inserted_fts = sqlx::query("INSERT INTO morphize_recall_fts (segmented_body) VALUES (?)")
        .bind(segmented_body)
        .execute(&mut **tx)
        .await?;
    let fts_rowid = inserted_fts.last_insert_rowid();

    sqlx::query(
        r#"INSERT INTO morphize_recall_docs
           (doc_id, fts_rowid, context_id, doc_kind, item_id, ref_alias, seq, turn, raw_body, segmented_body, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(doc_id) DO UPDATE SET
             fts_rowid = excluded.fts_rowid,
             seq = excluded.seq,
             turn = excluded.turn,
             raw_body = excluded.raw_body,
             segmented_body = excluded.segmented_body,
             updated_at = excluded.updated_at"#,
    )
    .bind(doc_id)
    .bind(fts_rowid)
    .bind(context_id)
    .bind(doc_kind)
    .bind(item_id)
    .bind(ref_alias)
    .bind(seq)
    .bind(turn)
    .bind(raw_body)
    .bind(segmented_body)
    .bind(updated_at)
    .execute(&mut **tx)
    .await?;

    Ok(())
}

async fn index_frame_recall_in_tx(
    tx: &mut Transaction<'_, Sqlite>,
    context_id: &str,
    frame: &morphize_context::ContextFrame,
    refs: &ContextReferences,
    updated_at: &str,
) -> MemoryResult<()> {
    let sources: Vec<&str> = frame.sources.iter().map(|s| refs.display(s)).collect();
    let raw_body = if sources.is_empty() {
        frame.body.clone()
    } else {
        format!("[sources: {}] {}", sources.join(", "), frame.body)
    };
    let doc_id = format!("{context_id}:frame:{}", frame.id);
    let segmented = format!("{} {}", frame.id, segment_recall_text(&raw_body));
    upsert_recall_doc_in_tx(
        tx,
        &doc_id,
        context_id,
        "frame",
        &frame.id,
        None,
        i64::try_from(frame.updated_version).unwrap_or(0),
        0,
        &raw_body,
        &segmented,
        updated_at,
    )
    .await
}

fn observation_from_row(row: &sqlx::sqlite::SqliteRow) -> MemoryResult<ObservationRecord> {
    let seq = u64::try_from(row.get::<i64, _>("seq"))
        .map_err(|_| MemoryError::Invalid("invalid observation seq".into()))?;
    let turn = u64::try_from(row.get::<i64, _>("turn")).unwrap_or(0);
    let kind_raw: String = row.get("kind");
    let kind = ObservationKind::from_storage(&kind_raw).map_err(MemoryError::Invalid)?;
    let created_str: String = row.get("created_at");
    let created_at = DateTime::parse_from_rfc3339(&created_str)
        .map_err(|err| MemoryError::Invalid(format!("invalid observation timestamp: {err}")))?
        .with_timezone(&Utc);
    Ok(ObservationRecord {
        seq,
        id: row.get("id"),
        external_id: row.get("external_id"),
        host_seq: row.get("host_seq"),
        turn,
        kind,
        tool_name: row.get("tool_name"),
        body: row.get("body"),
        body_tokens: u64::try_from(row.get::<i64, _>("body_tokens")).unwrap_or(0),
        created_at,
    })
}

fn score_candidate(item_id: &str, segmented: &str, terms: &[String], raw_query: &str) -> f64 {
    if !raw_query.is_empty() && item_id.eq_ignore_ascii_case(raw_query) {
        return 1000.0;
    }
    if terms.is_empty() {
        return 1.0;
    }
    let words: HashSet<&str> = segmented.split_whitespace().collect();
    let hits = terms
        .iter()
        .filter(|term| words.contains(term.as_str()) || segmented.contains(term.as_str()))
        .count();
    (hits as f64) / (terms.len() as f64)
}

fn parse_obs_id_seq(id: &str) -> Option<u64> {
    id.strip_prefix("obs-").and_then(|s| s.parse::<u64>().ok())
}

fn validate_context_id(context_id: &str) -> MemoryResult<()> {
    let trimmed = context_id.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return Err(MemoryError::Invalid(
            "context_id must be between 1 and 256 bytes".to_string(),
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
    {
        return Err(MemoryError::Invalid(format!(
            "context_id '{context_id}' contains disallowed characters"
        )));
    }
    Ok(())
}

pub fn build_project_options(
    turn: u64,
    token_budget: usize,
    inbox_limit: usize,
    inbox_char_budget: usize,
    current_turn_pointer_ids: BTreeSet<String>,
    host_slots: Vec<HostStateSlot>,
) -> ProjectOptions {
    ProjectOptions {
        turn,
        token_budget,
        inbox_limit,
        inbox_char_budget,
        current_turn_pointer_ids,
        host_slots,
        ..Default::default()
    }
}
