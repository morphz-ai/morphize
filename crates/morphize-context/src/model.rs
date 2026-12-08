use crate::context_state::MindState;
use crate::context_store::{ContextMutationPlan, ContextStateCommitment};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};

pub const EVENT_REFERENCE_PREFIX: &str = "@e";
pub const CONTEXT_PROTOCOL_VERSION: u64 = 1;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ObservationKind {
    UserMessage,
    AssistantMessage,
    ToolResult,
    HostEvent,
}

impl ObservationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UserMessage => "user_message",
            Self::AssistantMessage => "assistant_message",
            Self::ToolResult => "tool_result",
            Self::HostEvent => "host_event",
        }
    }

    pub fn from_storage(raw: &str) -> Result<Self, String> {
        match raw {
            "user_message" => Ok(Self::UserMessage),
            "assistant_message" => Ok(Self::AssistantMessage),
            "tool_result" => Ok(Self::ToolResult),
            "host_event" => Ok(Self::HostEvent),
            other => Err(format!("unknown observation kind '{other}'")),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ObservationRecord {
    pub seq: u64,
    pub id: String,
    pub external_id: Option<String>,
    pub host_seq: Option<i64>,
    pub turn: u64,
    pub kind: ObservationKind,
    pub tool_name: Option<String>,
    pub body: String,
    pub body_tokens: u64,
    pub created_at: DateTime<Utc>,
}

impl ObservationRecord {
    pub fn ref_alias(&self) -> String {
        format!("{EVENT_REFERENCE_PREFIX}{}", self.seq)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum PressureLevel {
    Normal,
    Notice,
    Warning,
    Critical,
}

impl PressureLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Notice => "notice",
            Self::Warning => "warning",
            Self::Critical => "critical",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextPressure {
    pub level: PressureLevel,
    pub estimated_tokens: usize,
    pub mind_tokens: usize,
    pub inbox_tokens: usize,
    pub overhead_tokens: usize,
    pub soft_limit: usize,
    pub hard_limit: usize,
    pub maintenance_reserve: usize,
    pub critical_limit: usize,
    pub remaining_tokens: usize,
    pub active_frames: usize,
    pub active_observations: usize,
    pub non_resident_observations: usize,
    pub bounded_maintenance_slice: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HostStateSlot {
    pub name: String,
    pub body_sexpr: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextViewManifest {
    pub context_id: String,
    pub mind_version: u64,
    pub state_hash: String,
    pub resident_frame_ids: BTreeSet<String>,
    pub resident_observation_ids: BTreeSet<String>,
    pub retired_frame_ids: BTreeSet<String>,
    pub retired_observation_ids: BTreeSet<String>,
    pub active_frame_count: usize,
    pub resident_observation_count: usize,
    pub non_resident_observation_count: usize,
    pub total_observation_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectOptions {
    pub turn: u64,
    pub token_budget: usize,
    pub soft_token_limit: Option<usize>,
    pub maintenance_reserve_tokens: Option<usize>,
    pub inbox_limit: usize,
    pub inbox_token_budget: Option<usize>,
    pub inbox_char_budget: usize,
    pub total_active_observation_tokens: Option<usize>,
    pub current_turn_pointer_ids: BTreeSet<String>,
    pub host_slots: Vec<HostStateSlot>,
}

impl Default for ProjectOptions {
    fn default() -> Self {
        Self {
            turn: 1,
            token_budget: 128_000,
            soft_token_limit: None,
            maintenance_reserve_tokens: None,
            inbox_limit: 40,
            inbox_token_budget: None,
            inbox_char_budget: 0,
            total_active_observation_tokens: None,
            current_turn_pointer_ids: BTreeSet::new(),
            host_slots: Vec::new(),
        }
    }
}

impl ProjectOptions {
    /// Resolves `(hard_limit, soft_limit, maintenance_reserve, critical_limit, inbox_token_budget)`.
    pub fn resolved_limits(&self) -> (usize, usize, usize, usize, usize) {
        let hard_limit = self.token_budget.max(1);
        let maintenance_reserve = self
            .maintenance_reserve_tokens
            .unwrap_or_else(|| (hard_limit / 8).max(1))
            .min(hard_limit.saturating_sub(1));
        let critical_limit = hard_limit.saturating_sub(maintenance_reserve).max(1);
        let soft_limit = self
            .soft_token_limit
            .unwrap_or_else(|| hard_limit.saturating_sub(hard_limit / 4))
            .min(critical_limit)
            .max(1);
        let inbox_token_budget = self.inbox_token_budget.unwrap_or_else(|| {
            if self.inbox_char_budget > 0 {
                self.inbox_char_budget.div_ceil(4).max(1)
            } else {
                critical_limit
            }
        });
        (
            hard_limit,
            soft_limit,
            maintenance_reserve,
            critical_limit,
            inbox_token_budget,
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectedContext {
    pub rendered_sexpr: String,
    pub mind_version: u64,
    pub state_hash: String,
    pub estimated_tokens: usize,
    pub pressure: ContextPressure,
    pub manifest: ContextViewManifest,
}

#[derive(Debug, Clone, Default)]
pub struct ContextReferences {
    pub alias_to_id: HashMap<String, String>,
    pub id_to_alias: HashMap<String, String>,
}

impl ContextReferences {
    pub fn from_observations<'a>(items: impl IntoIterator<Item = &'a ObservationRecord>) -> Self {
        let mut refs = Self::default();
        for item in items {
            let alias = item.ref_alias();
            refs.alias_to_id.insert(alias.clone(), item.id.clone());
            refs.id_to_alias.insert(item.id.clone(), alias);
        }
        refs
    }

    pub fn from_pairs(pairs: impl IntoIterator<Item = (u64, String)>) -> Self {
        let mut refs = Self::default();
        for (seq, id) in pairs {
            let alias = format!("{EVENT_REFERENCE_PREFIX}{seq}");
            refs.alias_to_id.insert(alias.clone(), id.clone());
            refs.id_to_alias.insert(id, alias);
        }
        refs
    }

    pub fn insert(&mut self, seq: u64, id: String) {
        let alias = format!("{EVENT_REFERENCE_PREFIX}{seq}");
        self.alias_to_id.insert(alias.clone(), id.clone());
        self.id_to_alias.insert(id, alias);
    }

    pub fn display<'a>(&'a self, id: &'a str) -> &'a str {
        self.id_to_alias.get(id).map(String::as_str).unwrap_or(id)
    }

    pub fn observation_reference(&self, id: &str) -> Option<&str> {
        self.id_to_alias.get(id).map(String::as_str)
    }

    pub fn resolve(&self, reference: &str) -> Result<String, String> {
        if !reference.starts_with(EVENT_REFERENCE_PREFIX) {
            return Ok(reference.to_string());
        }
        self.alias_to_id.get(reference).cloned().ok_or_else(|| {
            format!(
                "Context short reference '{reference}' does not exist; use an @eN ref shown in the current Context"
            )
        })
    }

    pub fn parse_alias_seq(reference: &str) -> Option<u64> {
        reference
            .strip_prefix(EVENT_REFERENCE_PREFIX)
            .and_then(|rest| rest.parse::<u64>().ok())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextChange {
    pub operation: String,
    pub target: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TxPlanResult {
    pub requested_base_version: u64,
    pub rebased_from_version: u64,
    pub rebased: bool,
    pub reason: Option<String>,
    pub next_state: MindState,
    pub commitment: ContextStateCommitment,
    pub plan: ContextMutationPlan,
    pub changes: Vec<ContextChange>,
}
