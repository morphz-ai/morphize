use morphize_context::context_db_runtime::ensure_schema_in_transaction;
use sqlx::{Sqlite, Transaction};

pub type MemoryResult<T> = Result<T, MemoryError>;

#[derive(Debug)]
pub enum MemoryError {
    Invalid(String),
    NotFound(String),
    Conflict(String),
    Database(sqlx::Error),
    ContextDb(morphize_context::context_db::ContextDbError),
    Json(serde_json::Error),
}

impl std::fmt::Display for MemoryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(msg) => write!(f, "invalid morphize request: {msg}"),
            Self::NotFound(msg) => write!(f, "morphize object not found: {msg}"),
            Self::Conflict(msg) => write!(f, "morphize conflict: {msg}"),
            Self::Database(err) => write!(f, "morphize sqlite error: {err}"),
            Self::ContextDb(err) => write!(f, "morphize ContextDB error: {err}"),
            Self::Json(err) => write!(f, "morphize json error: {err}"),
        }
    }
}

impl std::error::Error for MemoryError {}

impl From<sqlx::Error> for MemoryError {
    fn from(err: sqlx::Error) -> Self {
        Self::Database(err)
    }
}

impl From<morphize_context::context_db::ContextDbError> for MemoryError {
    fn from(err: morphize_context::context_db::ContextDbError) -> Self {
        Self::ContextDb(err)
    }
}

impl From<serde_json::Error> for MemoryError {
    fn from(err: serde_json::Error) -> Self {
        Self::Json(err)
    }
}

pub async fn initialize_memory_schema(tx: &mut Transaction<'_, Sqlite>) -> MemoryResult<()> {
    ensure_schema_in_transaction(tx).await?;

    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS morphize_contexts (
               context_id TEXT PRIMARY KEY,
               cognitive_tick INTEGER NOT NULL DEFAULT 0,
               last_host_seq INTEGER NOT NULL DEFAULT -1,
               hard_token_limit INTEGER,
               latest_manifest_json TEXT,
               created_at TEXT NOT NULL,
               updated_at TEXT NOT NULL
           )"#,
    )
    .execute(&mut **tx)
    .await?;

    let existing_cols: Vec<String> =
        sqlx::query_scalar::<_, String>("SELECT name FROM pragma_table_info('morphize_contexts')")
            .fetch_all(&mut **tx)
            .await?;
    if !existing_cols.iter().any(|c| c == "hard_token_limit") {
        sqlx::query("ALTER TABLE morphize_contexts ADD COLUMN hard_token_limit INTEGER")
            .execute(&mut **tx)
            .await?;
    }

    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS morphize_observations (
               context_id TEXT NOT NULL,
               seq INTEGER NOT NULL,
               id TEXT NOT NULL,
               external_id TEXT,
               host_seq INTEGER,
               turn INTEGER NOT NULL,
               kind TEXT NOT NULL,
               tool_name TEXT,
               body TEXT NOT NULL,
               body_tokens INTEGER NOT NULL,
               created_at TEXT NOT NULL,
               PRIMARY KEY (context_id, seq),
               UNIQUE (context_id, id),
               UNIQUE (context_id, external_id),
               FOREIGN KEY (context_id)
                 REFERENCES morphize_contexts(context_id)
                 ON DELETE CASCADE
           )"#,
    )
    .execute(&mut **tx)
    .await?;

    sqlx::query(
        r#"CREATE INDEX IF NOT EXISTS idx_morphize_observations_host_seq
           ON morphize_observations(context_id, host_seq)"#,
    )
    .execute(&mut **tx)
    .await?;

    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS morphize_recall_docs (
               doc_id TEXT PRIMARY KEY,
               fts_rowid INTEGER UNIQUE,
               context_id TEXT NOT NULL,
               doc_kind TEXT NOT NULL,
               item_id TEXT NOT NULL,
               ref_alias TEXT,
               seq INTEGER NOT NULL DEFAULT 0,
               turn INTEGER NOT NULL DEFAULT 0,
               raw_body TEXT NOT NULL,
               segmented_body TEXT NOT NULL,
               updated_at TEXT NOT NULL,
               UNIQUE (context_id, doc_kind, item_id),
               FOREIGN KEY (context_id)
                 REFERENCES morphize_contexts(context_id)
                 ON DELETE CASCADE
           )"#,
    )
    .execute(&mut **tx)
    .await?;

    sqlx::query(
        r#"CREATE INDEX IF NOT EXISTS idx_morphize_recall_docs_seq
           ON morphize_recall_docs(context_id, seq DESC, doc_id ASC)"#,
    )
    .execute(&mut **tx)
    .await?;

    sqlx::query(
        r#"CREATE VIRTUAL TABLE IF NOT EXISTS morphize_recall_fts USING fts5(
               segmented_body,
               tokenize = 'unicode61'
           )"#,
    )
    .execute(&mut **tx)
    .await?;

    Ok(())
}
