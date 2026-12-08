use morphize_context::model::{
    ContextPressure, HostStateSlot, ObservationKind, ProjectOptions, ProjectedContext,
};
use morphize_context::protocol::{context_tx_tool_spec, recall_tool_spec, render_static_protocol};
use morphize_memory::{
    IngestObservationInput, MorphizeEngine as RustEngine, RecallMode, RecallRequest,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::sync::Arc;

fn to_napi_err(err: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, err.to_string())
}

#[napi(object)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextHeadDto {
    pub context_id: String,
    pub mind_version: i64,
    pub state_hash: String,
    pub last_host_seq: i64,
    pub cognitive_tick: i64,
}

#[napi(object)]
#[derive(Debug, Clone, Deserialize)]
pub struct IngestObservationDto {
    pub external_id: Option<String>,
    pub host_seq: Option<i64>,
    pub turn: i64,
    pub kind: String,
    pub tool_name: Option<String>,
    pub body: String,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct IngestedObservationItemDto {
    pub seq: i64,
    pub id: String,
    pub ref_alias: String,
    pub external_id: Option<String>,
    pub deduplicated: bool,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct IngestReceiptDto {
    pub context_id: String,
    pub inserted_count: u32,
    pub deduplicated_count: u32,
    pub last_host_seq: i64,
    pub items: Vec<IngestedObservationItemDto>,
}

#[napi(object)]
#[derive(Debug, Clone, Deserialize)]
pub struct HostStateSlotDto {
    pub name: String,
    pub body_sexpr: String,
}

#[napi(object)]
#[derive(Debug, Clone, Deserialize, Default)]
pub struct ProjectOptionsDto {
    pub turn: Option<i64>,
    pub token_budget: Option<u32>,
    pub soft_token_limit: Option<u32>,
    pub maintenance_reserve_tokens: Option<u32>,
    pub inbox_limit: Option<u32>,
    pub inbox_token_budget: Option<u32>,
    pub inbox_char_budget: Option<u32>,
    pub current_turn_pointer_ids: Option<Vec<String>>,
    pub host_slots: Option<Vec<HostStateSlotDto>>,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct ContextPressureDto {
    pub level: String,
    pub estimated_tokens: u32,
    pub mind_tokens: u32,
    pub inbox_tokens: u32,
    pub overhead_tokens: u32,
    pub soft_limit: u32,
    pub hard_limit: u32,
    pub maintenance_reserve: u32,
    pub critical_limit: u32,
    pub remaining_tokens: u32,
    pub active_frames: u32,
    pub active_observations: u32,
    pub non_resident_observations: u32,
    pub bounded_maintenance_slice: bool,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct ContextViewManifestDto {
    pub context_id: String,
    pub mind_version: i64,
    pub state_hash: String,
    pub resident_frame_ids: Vec<String>,
    pub resident_observation_ids: Vec<String>,
    pub retired_frame_ids: Vec<String>,
    pub retired_observation_ids: Vec<String>,
    pub active_frame_count: u32,
    pub resident_observation_count: u32,
    pub non_resident_observation_count: u32,
    pub total_observation_count: i64,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct ProjectedContextDto {
    pub rendered_sexpr: String,
    pub mind_version: i64,
    pub state_hash: String,
    pub estimated_tokens: u32,
    pub pressure: ContextPressureDto,
    pub manifest: ContextViewManifestDto,
}

fn build_project_options(options: Option<ProjectOptionsDto>) -> ProjectOptions {
    let dto = options.unwrap_or_default();
    let defaults = ProjectOptions::default();
    ProjectOptions {
        turn: dto
            .turn
            .map(|v| u64::try_from(v.max(0)).unwrap_or(0))
            .unwrap_or(defaults.turn),
        token_budget: dto
            .token_budget
            .map(|v| v as usize)
            .unwrap_or(defaults.token_budget),
        soft_token_limit: dto.soft_token_limit.map(|v| v as usize),
        maintenance_reserve_tokens: dto.maintenance_reserve_tokens.map(|v| v as usize),
        inbox_limit: dto
            .inbox_limit
            .map(|v| v as usize)
            .unwrap_or(defaults.inbox_limit),
        inbox_token_budget: dto.inbox_token_budget.map(|v| v as usize),
        inbox_char_budget: dto
            .inbox_char_budget
            .map(|v| v as usize)
            .unwrap_or(defaults.inbox_char_budget),
        total_active_observation_tokens: None,
        current_turn_pointer_ids: dto
            .current_turn_pointer_ids
            .unwrap_or_default()
            .into_iter()
            .collect::<BTreeSet<_>>(),
        host_slots: dto
            .host_slots
            .unwrap_or_default()
            .into_iter()
            .map(|s| HostStateSlot {
                name: s.name,
                body_sexpr: s.body_sexpr,
            })
            .collect(),
    }
}

fn pressure_to_dto(p: ContextPressure) -> ContextPressureDto {
    ContextPressureDto {
        level: p.level.as_str().to_string(),
        estimated_tokens: u32::try_from(p.estimated_tokens).unwrap_or(u32::MAX),
        mind_tokens: u32::try_from(p.mind_tokens).unwrap_or(u32::MAX),
        inbox_tokens: u32::try_from(p.inbox_tokens).unwrap_or(u32::MAX),
        overhead_tokens: u32::try_from(p.overhead_tokens).unwrap_or(u32::MAX),
        soft_limit: u32::try_from(p.soft_limit).unwrap_or(u32::MAX),
        hard_limit: u32::try_from(p.hard_limit).unwrap_or(u32::MAX),
        maintenance_reserve: u32::try_from(p.maintenance_reserve).unwrap_or(u32::MAX),
        critical_limit: u32::try_from(p.critical_limit).unwrap_or(u32::MAX),
        remaining_tokens: u32::try_from(p.remaining_tokens).unwrap_or(u32::MAX),
        active_frames: u32::try_from(p.active_frames).unwrap_or(u32::MAX),
        active_observations: u32::try_from(p.active_observations).unwrap_or(u32::MAX),
        non_resident_observations: u32::try_from(p.non_resident_observations).unwrap_or(u32::MAX),
        bounded_maintenance_slice: p.bounded_maintenance_slice,
    }
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct ContextChangeDto {
    pub operation: String,
    pub target: String,
    pub detail: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct TxCommitReceiptDto {
    pub status: String,
    pub context_id: String,
    pub requested_base_version: i64,
    pub new_version: i64,
    pub rebased: bool,
    pub state_hash: String,
    pub changes: Vec<ContextChangeDto>,
    pub finalized_retirements: Vec<String>,
    pub receipt_sexpr: String,
}

#[napi(object)]
#[derive(Debug, Clone, Deserialize, Default)]
pub struct RecallRequestDto {
    pub mode: Option<String>,
    pub query: Option<String>,
    pub ids: Option<Vec<String>>,
    pub from_seq: Option<i64>,
    pub to_seq: Option<i64>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
    pub include_resident: Option<bool>,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct RecallHitDto {
    pub doc_kind: String,
    pub item_id: String,
    pub ref_alias: Option<String>,
    pub seq: i64,
    pub turn: i64,
    pub resident: bool,
    pub retired: bool,
    pub score: f64,
    pub preview: String,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct RecallPageDto {
    pub mode: String,
    pub segmenter: String,
    pub hits: Vec<RecallHitDto>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub truncated_by_budget: bool,
    pub rendered_sexpr: String,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct FrameSummaryDto {
    pub id: String,
    pub revision: i64,
    pub retired: bool,
    pub retiring: bool,
    pub protected: bool,
    pub sources: Vec<String>,
    pub body: String,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct RelationSummaryDto {
    pub subject: String,
    pub relation: String,
    pub object: String,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct CheckpointSummaryDto {
    pub id: String,
    pub created_version: i64,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct ActiveObservationSummaryDto {
    pub seq: i64,
    pub id: String,
    pub ref_alias: String,
    pub turn: i64,
    pub kind: String,
    pub tool_name: Option<String>,
    pub body_tokens: i64,
    pub preview: String,
    pub resident: bool,
    pub created_at: String,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct ActiveObservationPageDto {
    pub items: Vec<ActiveObservationSummaryDto>,
    pub has_more: bool,
    pub next_before_seq: Option<i64>,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct ContextInspectionDto {
    pub context_id: String,
    pub mind_version: i64,
    pub state_hash: String,
    pub last_host_seq: i64,
    pub cognitive_tick: i64,
    pub hard_token_limit: Option<u32>,
    pub total_observations: i64,
    pub retired_observations: i64,
    pub active_frames: u32,
    pub retired_frames: u32,
    pub retiring_frames: u32,
    pub protected_count: u32,
    pub frames: Vec<FrameSummaryDto>,
    pub relations: Vec<RelationSummaryDto>,
    pub checkpoints: Vec<CheckpointSummaryDto>,
}

#[napi(object)]
#[derive(Debug, Clone, Deserialize)]
pub struct ProtocolClauseDto {
    pub name: String,
    pub body: String,
}

#[napi(object)]
#[derive(Debug, Clone, Serialize)]
pub struct ToolSpecDto {
    pub name: String,
    pub description: String,
    pub parameter_description: String,
}

#[napi]
pub struct MorphizeEngine {
    inner: Arc<RustEngine>,
}

fn projected_to_dto(projected: ProjectedContext) -> ProjectedContextDto {
    ProjectedContextDto {
        rendered_sexpr: projected.rendered_sexpr,
        mind_version: i64::try_from(projected.mind_version).unwrap_or(i64::MAX),
        state_hash: projected.state_hash,
        estimated_tokens: u32::try_from(projected.estimated_tokens).unwrap_or(u32::MAX),
        pressure: pressure_to_dto(projected.pressure),
        manifest: ContextViewManifestDto {
            context_id: projected.manifest.context_id,
            mind_version: i64::try_from(projected.manifest.mind_version).unwrap_or(i64::MAX),
            state_hash: projected.manifest.state_hash,
            resident_frame_ids: projected.manifest.resident_frame_ids.into_iter().collect(),
            resident_observation_ids: projected
                .manifest
                .resident_observation_ids
                .into_iter()
                .collect(),
            retired_frame_ids: projected.manifest.retired_frame_ids.into_iter().collect(),
            retired_observation_ids: projected
                .manifest
                .retired_observation_ids
                .into_iter()
                .collect(),
            active_frame_count: u32::try_from(projected.manifest.active_frame_count)
                .unwrap_or(u32::MAX),
            resident_observation_count: u32::try_from(
                projected.manifest.resident_observation_count,
            )
            .unwrap_or(u32::MAX),
            non_resident_observation_count: u32::try_from(
                projected.manifest.non_resident_observation_count,
            )
            .unwrap_or(u32::MAX),
            total_observation_count: i64::try_from(projected.manifest.total_observation_count)
                .unwrap_or(i64::MAX),
        },
    }
}

#[napi]
impl MorphizeEngine {
    #[napi(factory)]
    pub async fn open(db_path: String) -> Result<Self> {
        let engine = RustEngine::open(&db_path).await.map_err(to_napi_err)?;
        Ok(Self {
            inner: Arc::new(engine),
        })
    }

    #[napi]
    pub async fn ensure_context(&self, context_id: String) -> Result<ContextHeadDto> {
        let head = self
            .inner
            .ensure_context(&context_id)
            .await
            .map_err(to_napi_err)?;
        Ok(ContextHeadDto {
            context_id: head.context_id,
            mind_version: i64::try_from(head.mind_version).unwrap_or(i64::MAX),
            state_hash: head.state_hash,
            last_host_seq: head.last_host_seq,
            cognitive_tick: i64::try_from(head.cognitive_tick).unwrap_or(i64::MAX),
        })
    }

    #[napi]
    pub async fn ingest_observations(
        &self,
        context_id: String,
        items: Vec<IngestObservationDto>,
    ) -> Result<IngestReceiptDto> {
        let mut parsed = Vec::with_capacity(items.len());
        for item in items {
            let kind = ObservationKind::from_storage(&item.kind).map_err(to_napi_err)?;
            parsed.push(IngestObservationInput {
                external_id: item.external_id,
                host_seq: item.host_seq,
                turn: u64::try_from(item.turn.max(0)).unwrap_or(0),
                kind,
                tool_name: item.tool_name,
                body: item.body,
            });
        }
        let receipt = self
            .inner
            .ingest_observations(&context_id, parsed)
            .await
            .map_err(to_napi_err)?;
        Ok(IngestReceiptDto {
            context_id: receipt.context_id,
            inserted_count: u32::try_from(receipt.inserted_count).unwrap_or(u32::MAX),
            deduplicated_count: u32::try_from(receipt.deduplicated_count).unwrap_or(u32::MAX),
            last_host_seq: receipt.last_host_seq,
            items: receipt
                .items
                .into_iter()
                .map(|i| IngestedObservationItemDto {
                    seq: i64::try_from(i.seq).unwrap_or(i64::MAX),
                    id: i.id,
                    ref_alias: i.ref_alias,
                    external_id: i.external_id,
                    deduplicated: i.deduplicated,
                })
                .collect(),
        })
    }

    #[napi]
    pub async fn project(
        &self,
        context_id: String,
        options: Option<ProjectOptionsDto>,
    ) -> Result<ProjectedContextDto> {
        let opts = build_project_options(options);
        let projected = self
            .inner
            .project(&context_id, opts)
            .await
            .map_err(to_napi_err)?;
        Ok(projected_to_dto(projected))
    }

    #[napi]
    pub async fn preview_projection(
        &self,
        context_id: String,
        options: Option<ProjectOptionsDto>,
    ) -> Result<ProjectedContextDto> {
        let opts = build_project_options(options);
        let projected = self
            .inner
            .preview_projection(&context_id, opts)
            .await
            .map_err(to_napi_err)?;
        Ok(projected_to_dto(projected))
    }

    #[napi]
    pub async fn evaluate_pressure(
        &self,
        context_id: String,
        options: Option<ProjectOptionsDto>,
    ) -> Result<ContextPressureDto> {
        let opts = build_project_options(options);
        let pressure = self
            .inner
            .evaluate_pressure(&context_id, opts)
            .await
            .map_err(to_napi_err)?;
        Ok(pressure_to_dto(pressure))
    }

    #[napi]
    pub async fn apply_context_tx(
        &self,
        context_id: String,
        tx_sexpr: String,
    ) -> Result<TxCommitReceiptDto> {
        let receipt = self
            .inner
            .apply_context_tx(&context_id, &tx_sexpr)
            .await
            .map_err(to_napi_err)?;
        Ok(TxCommitReceiptDto {
            status: receipt.status,
            context_id: receipt.context_id,
            requested_base_version: i64::try_from(receipt.requested_base_version)
                .unwrap_or(i64::MAX),
            new_version: i64::try_from(receipt.new_version).unwrap_or(i64::MAX),
            rebased: receipt.rebased,
            state_hash: receipt.state_hash,
            changes: receipt
                .changes
                .into_iter()
                .map(|c| ContextChangeDto {
                    operation: c.operation,
                    target: c.target,
                    detail: c.detail,
                })
                .collect(),
            finalized_retirements: receipt.finalized_retirements,
            receipt_sexpr: receipt.receipt_sexpr,
        })
    }

    #[napi]
    pub async fn recall(
        &self,
        context_id: String,
        request: RecallRequestDto,
    ) -> Result<RecallPageDto> {
        let mode = match request.mode.as_deref().unwrap_or("search") {
            "search" => RecallMode::Search,
            "by_id" => RecallMode::ById,
            "range" => RecallMode::Range,
            "retired_frames" => RecallMode::RetiredFrames,
            other => {
                return Err(to_napi_err(format!("unknown recall mode '{other}'")));
            }
        };
        let req = RecallRequest {
            mode,
            query: request.query,
            ids: request.ids.unwrap_or_default(),
            from_seq: request.from_seq.map(|v| u64::try_from(v.max(0)).unwrap_or(0)),
            to_seq: request.to_seq.map(|v| u64::try_from(v.max(0)).unwrap_or(0)),
            limit: request.limit.map(|v| v as usize),
            cursor: request.cursor,
            include_resident: request.include_resident.unwrap_or(false),
        };
        let page = self
            .inner
            .recall(&context_id, req)
            .await
            .map_err(to_napi_err)?;
        let mode_str = match page.mode {
            RecallMode::Search => "search",
            RecallMode::ById => "by_id",
            RecallMode::Range => "range",
            RecallMode::RetiredFrames => "retired_frames",
        };
        Ok(RecallPageDto {
            mode: mode_str.to_string(),
            segmenter: page.segmenter,
            hits: page
                .hits
                .into_iter()
                .map(|h| RecallHitDto {
                    doc_kind: h.doc_kind,
                    item_id: h.item_id,
                    ref_alias: h.ref_alias,
                    seq: i64::try_from(h.seq).unwrap_or(i64::MAX),
                    turn: i64::try_from(h.turn).unwrap_or(i64::MAX),
                    resident: h.resident,
                    retired: h.retired,
                    score: h.score,
                    preview: h.preview,
                })
                .collect(),
            next_cursor: page.next_cursor,
            has_more: page.has_more,
            truncated_by_budget: page.truncated_by_budget,
            rendered_sexpr: page.rendered_sexpr,
        })
    }

    #[napi]
    pub async fn get_hard_token_limit(&self, context_id: String) -> Result<Option<u32>> {
        let limit = self
            .inner
            .get_hard_token_limit(&context_id)
            .await
            .map_err(to_napi_err)?;
        Ok(limit.map(|v| u32::try_from(v).unwrap_or(u32::MAX)))
    }

    #[napi]
    pub async fn set_hard_token_limit(
        &self,
        context_id: String,
        hard_token_limit: Option<u32>,
    ) -> Result<Option<u32>> {
        let updated = self
            .inner
            .set_hard_token_limit(&context_id, hard_token_limit.map(|v| v as usize))
            .await
            .map_err(to_napi_err)?;
        Ok(updated.map(|v| u32::try_from(v).unwrap_or(u32::MAX)))
    }

    #[napi]
    pub async fn list_active_observations(
        &self,
        context_id: String,
        before_seq: Option<i64>,
        limit: Option<u32>,
    ) -> Result<ActiveObservationPageDto> {
        let cursor = before_seq
            .filter(|v| *v > 0)
            .and_then(|v| u64::try_from(v).ok());
        let page = self
            .inner
            .list_active_observations(&context_id, cursor, limit.unwrap_or(30) as usize)
            .await
            .map_err(to_napi_err)?;
        Ok(ActiveObservationPageDto {
            items: page
                .items
                .into_iter()
                .map(|item| ActiveObservationSummaryDto {
                    seq: i64::try_from(item.seq).unwrap_or(i64::MAX),
                    id: item.id,
                    ref_alias: item.ref_alias,
                    turn: i64::try_from(item.turn).unwrap_or(i64::MAX),
                    kind: item.kind.as_str().to_string(),
                    tool_name: item.tool_name,
                    body_tokens: i64::try_from(item.body_tokens).unwrap_or(i64::MAX),
                    preview: item.preview,
                    resident: item.resident,
                    created_at: item.created_at,
                })
                .collect(),
            has_more: page.has_more,
            next_before_seq: page
                .next_before_seq
                .map(|s| i64::try_from(s).unwrap_or(i64::MAX)),
        })
    }

    #[napi]
    pub async fn inspect(&self, context_id: String) -> Result<ContextInspectionDto> {
        let info = self.inner.inspect(&context_id).await.map_err(to_napi_err)?;
        Ok(ContextInspectionDto {
            context_id: info.context_id,
            mind_version: i64::try_from(info.mind_version).unwrap_or(i64::MAX),
            state_hash: info.state_hash,
            last_host_seq: info.last_host_seq,
            cognitive_tick: i64::try_from(info.cognitive_tick).unwrap_or(i64::MAX),
            hard_token_limit: info
                .hard_token_limit
                .map(|v| u32::try_from(v).unwrap_or(u32::MAX)),
            total_observations: i64::try_from(info.total_observations).unwrap_or(i64::MAX),
            retired_observations: i64::try_from(info.retired_observations).unwrap_or(i64::MAX),
            active_frames: u32::try_from(info.active_frames).unwrap_or(u32::MAX),
            retired_frames: u32::try_from(info.retired_frames).unwrap_or(u32::MAX),
            retiring_frames: u32::try_from(info.retiring_frames).unwrap_or(u32::MAX),
            protected_count: u32::try_from(info.protected_count).unwrap_or(u32::MAX),
            frames: info
                .frames
                .into_iter()
                .map(|f| FrameSummaryDto {
                    id: f.id,
                    revision: i64::try_from(f.revision).unwrap_or(i64::MAX),
                    retired: f.retired,
                    retiring: f.retiring,
                    protected: f.protected,
                    sources: f.sources,
                    body: f.body,
                })
                .collect(),
            relations: info
                .relations
                .into_iter()
                .map(|r| RelationSummaryDto {
                    subject: r.subject,
                    relation: r.relation,
                    object: r.object,
                })
                .collect(),
            checkpoints: info
                .checkpoints
                .into_iter()
                .map(|c| CheckpointSummaryDto {
                    id: c.id,
                    created_version: i64::try_from(c.created_version).unwrap_or(i64::MAX),
                })
                .collect(),
        })
    }

    #[napi]
    pub fn static_protocol(&self, extra_clauses: Option<Vec<ProtocolClauseDto>>) -> String {
        let items = extra_clauses.unwrap_or_default();
        let refs: Vec<(&str, &str)> = items
            .iter()
            .map(|c| (c.name.as_str(), c.body.as_str()))
            .collect();
        render_static_protocol(&refs)
    }

    #[napi]
    pub async fn close(&self) -> Result<()> {
        self.inner.close().await;
        Ok(())
    }
}

#[napi]
pub fn static_protocol(extra_clauses: Option<Vec<ProtocolClauseDto>>) -> String {
    let items = extra_clauses.unwrap_or_default();
    let refs: Vec<(&str, &str)> = items
        .iter()
        .map(|c| (c.name.as_str(), c.body.as_str()))
        .collect();
    render_static_protocol(&refs)
}

#[napi]
pub fn context_tx_tool_spec_json() -> ToolSpecDto {
    let spec = context_tx_tool_spec();
    ToolSpecDto {
        name: spec.name,
        description: spec.description,
        parameter_description: spec.parameter_description,
    }
}

#[napi]
pub fn recall_tool_spec_json() -> ToolSpecDto {
    let spec = recall_tool_spec();
    ToolSpecDto {
        name: spec.name,
        description: spec.description,
        parameter_description: spec.parameter_description,
    }
}
