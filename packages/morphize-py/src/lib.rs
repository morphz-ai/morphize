use morphize_context::model::{HostStateSlot, ObservationKind, ProjectOptions};
use morphize_context::protocol::render_static_protocol;
use morphize_memory::{
    IngestObservationInput, MorphizeEngine as RustEngine, RecallMode, RecallRequest,
};
use pyo3::exceptions::{PyRuntimeError, PyTypeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyAny, PyBool, PyDict, PyFloat, PyInt, PyList, PyString};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::sync::Arc;
use tokio::runtime::Runtime;

fn to_runtime_err(err: impl std::fmt::Display) -> PyErr {
    PyRuntimeError::new_err(err.to_string())
}

fn to_value_err(err: impl std::fmt::Display) -> PyErr {
    PyValueError::new_err(err.to_string())
}

fn json_to_py<'py>(py: Python<'py>, value: &Value) -> PyResult<Bound<'py, PyAny>> {
    match value {
        Value::Null => Ok(py.None().into_bound(py)),
        Value::Bool(b) => Ok(b.into_pyobject(py)?.to_owned().into_any()),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(i.into_pyobject(py)?.into_any())
            } else if let Some(u) = n.as_u64() {
                Ok(u.into_pyobject(py)?.into_any())
            } else if let Some(f) = n.as_f64() {
                Ok(f.into_pyobject(py)?.into_any())
            } else {
                Err(PyValueError::new_err("unsupported JSON number"))
            }
        }
        Value::String(s) => Ok(PyString::new(py, s).into_any()),
        Value::Array(items) => {
            let mut converted = Vec::with_capacity(items.len());
            for item in items {
                converted.push(json_to_py(py, item)?);
            }
            Ok(PyList::new(py, converted)?.into_any())
        }
        Value::Object(map) => {
            let dict = PyDict::new(py);
            for (k, v) in map {
                dict.set_item(k, json_to_py(py, v)?)?;
            }
            Ok(dict.into_any())
        }
    }
}

fn py_to_json(obj: &Bound<'_, PyAny>) -> PyResult<Value> {
    if obj.is_none() {
        return Ok(Value::Null);
    }
    if obj.is_instance_of::<PyBool>() {
        return Ok(Value::Bool(obj.extract::<bool>()?));
    }
    if obj.is_instance_of::<PyInt>() {
        if let Ok(i) = obj.extract::<i64>() {
            return Ok(Value::Number(i.into()));
        }
        let u = obj.extract::<u64>()?;
        return Ok(Value::Number(u.into()));
    }
    if obj.is_instance_of::<PyFloat>() {
        let f = obj.extract::<f64>()?;
        let num = serde_json::Number::from_f64(f)
            .ok_or_else(|| PyValueError::new_err("non-finite float is not valid JSON"))?;
        return Ok(Value::Number(num));
    }
    if obj.is_instance_of::<PyString>() {
        return Ok(Value::String(obj.extract::<String>()?));
    }
    if let Ok(dict) = obj.downcast::<PyDict>() {
        let mut map = Map::new();
        for (k, v) in dict.iter() {
            let key = k.extract::<String>().map_err(|_| {
                PyTypeError::new_err("dictionary keys passed to Morphize must be strings")
            })?;
            map.insert(key, py_to_json(&v)?);
        }
        return Ok(Value::Object(map));
    }
    if let Ok(list) = obj.downcast::<PyList>() {
        let mut out = Vec::with_capacity(list.len());
        for item in list.iter() {
            out.push(py_to_json(&item)?);
        }
        return Ok(Value::Array(out));
    }
    if let Ok(iter) = obj.try_iter() {
        let mut out = Vec::new();
        for item in iter {
            out.push(py_to_json(&item?)?);
        }
        return Ok(Value::Array(out));
    }
    Err(PyTypeError::new_err(format!(
        "unsupported Python type for Morphize argument: {}",
        obj.get_type().name()?
    )))
}

fn serialize_to_py<'py>(py: Python<'py>, value: &impl serde::Serialize) -> PyResult<Bound<'py, PyAny>> {
    let json = serde_json::to_value(value).map_err(to_runtime_err)?;
    json_to_py(py, &json)
}

#[derive(Debug, Deserialize)]
struct PyIngestObservationInput {
    external_id: Option<String>,
    host_seq: Option<i64>,
    turn: u64,
    kind: String,
    tool_name: Option<String>,
    body: String,
}

#[derive(Debug, Deserialize)]
struct PyHostStateSlotInput {
    name: String,
    body_sexpr: String,
}

#[derive(Debug, Default, Deserialize)]
struct PyProjectOptionsInput {
    turn: Option<u64>,
    token_budget: Option<usize>,
    soft_token_limit: Option<usize>,
    maintenance_reserve_tokens: Option<usize>,
    inbox_limit: Option<usize>,
    inbox_token_budget: Option<usize>,
    inbox_char_budget: Option<usize>,
    current_turn_pointer_ids: Option<Vec<String>>,
    host_slots: Option<Vec<PyHostStateSlotInput>>,
}

#[derive(Debug, Default, Deserialize)]
struct PyRecallRequestInput {
    mode: Option<String>,
    query: Option<String>,
    ids: Option<Vec<String>>,
    from_seq: Option<u64>,
    to_seq: Option<u64>,
    limit: Option<usize>,
    cursor: Option<String>,
    include_resident: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct PyProtocolClauseInput {
    name: String,
    body: String,
}

fn parse_project_options(options: Option<&Bound<'_, PyAny>>) -> PyResult<ProjectOptions> {
    let defaults = ProjectOptions::default();
    let Some(obj) = options else {
        return Ok(defaults);
    };
    if obj.is_none() {
        return Ok(defaults);
    }
    let val = py_to_json(obj)?;
    let input: PyProjectOptionsInput = serde_json::from_value(val).map_err(to_value_err)?;
    Ok(ProjectOptions {
        turn: input.turn.unwrap_or(defaults.turn),
        token_budget: input.token_budget.unwrap_or(defaults.token_budget),
        soft_token_limit: input.soft_token_limit,
        maintenance_reserve_tokens: input.maintenance_reserve_tokens,
        inbox_limit: input.inbox_limit.unwrap_or(defaults.inbox_limit),
        inbox_token_budget: input.inbox_token_budget,
        inbox_char_budget: input.inbox_char_budget.unwrap_or(defaults.inbox_char_budget),
        total_active_observation_tokens: None,
        current_turn_pointer_ids: input
            .current_turn_pointer_ids
            .unwrap_or_default()
            .into_iter()
            .collect::<BTreeSet<_>>(),
        host_slots: input
            .host_slots
            .unwrap_or_default()
            .into_iter()
            .map(|s| HostStateSlot {
                name: s.name,
                body_sexpr: s.body_sexpr,
            })
            .collect(),
    })
}

fn parse_extra_clauses(clauses: Option<&Bound<'_, PyAny>>) -> PyResult<Vec<(String, String)>> {
    let Some(obj) = clauses else {
        return Ok(Vec::new());
    };
    if obj.is_none() {
        return Ok(Vec::new());
    }
    let val = py_to_json(obj)?;
    let parsed: Vec<PyProtocolClauseInput> = serde_json::from_value(val).map_err(to_value_err)?;
    Ok(parsed.into_iter().map(|c| (c.name, c.body)).collect())
}

#[pyclass(name = "MorphizeEngine")]
pub struct PyMorphizeEngine {
    rt: Arc<Runtime>,
    inner: Arc<RustEngine>,
}

#[pymethods]
impl PyMorphizeEngine {
    #[staticmethod]
    pub fn open(py: Python<'_>, db_path: String) -> PyResult<Self> {
        let rt = Arc::new(
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(to_runtime_err)?,
        );
        let engine = py
            .allow_threads(|| rt.block_on(RustEngine::open(&db_path)))
            .map_err(to_runtime_err)?;
        Ok(Self {
            rt,
            inner: Arc::new(engine),
        })
    }

    pub fn __enter__(slf: Py<Self>) -> Py<Self> {
        slf
    }

    #[pyo3(signature = (_exc_type=None, _exc_value=None, _traceback=None))]
    pub fn __exit__(
        &self,
        py: Python<'_>,
        _exc_type: Option<&Bound<'_, PyAny>>,
        _exc_value: Option<&Bound<'_, PyAny>>,
        _traceback: Option<&Bound<'_, PyAny>>,
    ) -> bool {
        self.close(py);
        false
    }

    pub fn ensure_context<'py>(
        &self,
        py: Python<'py>,
        context_id: String,
    ) -> PyResult<Bound<'py, PyAny>> {
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        let head = py
            .allow_threads(|| rt.block_on(inner.ensure_context(&context_id)))
            .map_err(to_runtime_err)?;
        serialize_to_py(py, &head)
    }

    pub fn ingest_observations<'py>(
        &self,
        py: Python<'py>,
        context_id: String,
        items: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyAny>> {
        let val = py_to_json(items)?;
        let raw_items: Vec<PyIngestObservationInput> =
            serde_json::from_value(val).map_err(to_value_err)?;
        let mut parsed = Vec::with_capacity(raw_items.len());
        for item in raw_items {
            let kind = ObservationKind::from_storage(&item.kind).map_err(to_value_err)?;
            parsed.push(IngestObservationInput {
                external_id: item.external_id,
                host_seq: item.host_seq,
                turn: item.turn,
                kind,
                tool_name: item.tool_name,
                body: item.body,
            });
        }
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        let receipt = py
            .allow_threads(|| rt.block_on(inner.ingest_observations(&context_id, parsed)))
            .map_err(to_runtime_err)?;
        serialize_to_py(py, &receipt)
    }

    #[pyo3(signature = (context_id, options=None))]
    pub fn project<'py>(
        &self,
        py: Python<'py>,
        context_id: String,
        options: Option<&Bound<'py, PyAny>>,
    ) -> PyResult<Bound<'py, PyAny>> {
        let opts = parse_project_options(options)?;
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        let projected = py
            .allow_threads(|| rt.block_on(inner.project(&context_id, opts)))
            .map_err(to_runtime_err)?;
        serialize_to_py(py, &projected)
    }

    #[pyo3(signature = (context_id, options=None))]
    pub fn preview_projection<'py>(
        &self,
        py: Python<'py>,
        context_id: String,
        options: Option<&Bound<'py, PyAny>>,
    ) -> PyResult<Bound<'py, PyAny>> {
        let opts = parse_project_options(options)?;
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        let projected = py
            .allow_threads(|| rt.block_on(inner.preview_projection(&context_id, opts)))
            .map_err(to_runtime_err)?;
        serialize_to_py(py, &projected)
    }

    #[pyo3(signature = (context_id, options=None))]
    pub fn evaluate_pressure<'py>(
        &self,
        py: Python<'py>,
        context_id: String,
        options: Option<&Bound<'py, PyAny>>,
    ) -> PyResult<Bound<'py, PyAny>> {
        let opts = parse_project_options(options)?;
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        let pressure = py
            .allow_threads(|| rt.block_on(inner.evaluate_pressure(&context_id, opts)))
            .map_err(to_runtime_err)?;
        serialize_to_py(py, &pressure)
    }

    pub fn apply_context_tx<'py>(
        &self,
        py: Python<'py>,
        context_id: String,
        tx_sexpr: String,
    ) -> PyResult<Bound<'py, PyAny>> {
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        let receipt = py
            .allow_threads(|| rt.block_on(inner.apply_context_tx(&context_id, &tx_sexpr)))
            .map_err(to_runtime_err)?;
        serialize_to_py(py, &receipt)
    }

    pub fn recall<'py>(
        &self,
        py: Python<'py>,
        context_id: String,
        request: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyAny>> {
        let val = py_to_json(request)?;
        let req_input: PyRecallRequestInput =
            serde_json::from_value(val).map_err(to_value_err)?;
        let mode = match req_input.mode.as_deref().unwrap_or("search") {
            "search" => RecallMode::Search,
            "by_id" => RecallMode::ById,
            "range" => RecallMode::Range,
            "retired_frames" => RecallMode::RetiredFrames,
            other => return Err(to_value_err(format!("unknown recall mode '{other}'"))),
        };
        let req = RecallRequest {
            mode,
            query: req_input.query,
            ids: req_input.ids.unwrap_or_default(),
            from_seq: req_input.from_seq,
            to_seq: req_input.to_seq,
            limit: req_input.limit,
            cursor: req_input.cursor,
            include_resident: req_input.include_resident.unwrap_or(false),
        };
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        let page = py
            .allow_threads(|| rt.block_on(inner.recall(&context_id, req)))
            .map_err(to_runtime_err)?;
        serialize_to_py(py, &page)
    }

    pub fn get_hard_token_limit(&self, py: Python<'_>, context_id: String) -> PyResult<Option<usize>> {
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        py.allow_threads(|| rt.block_on(inner.get_hard_token_limit(&context_id)))
            .map_err(to_runtime_err)
    }

    #[pyo3(signature = (context_id, hard_token_limit=None))]
    pub fn set_hard_token_limit(
        &self,
        py: Python<'_>,
        context_id: String,
        hard_token_limit: Option<usize>,
    ) -> PyResult<Option<usize>> {
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        py.allow_threads(|| {
            rt.block_on(inner.set_hard_token_limit(&context_id, hard_token_limit))
        })
        .map_err(to_runtime_err)
    }

    #[pyo3(signature = (context_id, before_seq=None, limit=None))]
    pub fn list_active_observations<'py>(
        &self,
        py: Python<'py>,
        context_id: String,
        before_seq: Option<u64>,
        limit: Option<usize>,
    ) -> PyResult<Bound<'py, PyAny>> {
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        let cursor = before_seq.filter(|v| *v > 0);
        let page = py
            .allow_threads(|| {
                rt.block_on(inner.list_active_observations(&context_id, cursor, limit.unwrap_or(30)))
            })
            .map_err(to_runtime_err)?;
        serialize_to_py(py, &page)
    }

    pub fn inspect<'py>(
        &self,
        py: Python<'py>,
        context_id: String,
    ) -> PyResult<Bound<'py, PyAny>> {
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        let info = py
            .allow_threads(|| rt.block_on(inner.inspect(&context_id)))
            .map_err(to_runtime_err)?;
        serialize_to_py(py, &info)
    }

    #[pyo3(signature = (extra_clauses=None))]
    pub fn static_protocol(&self, extra_clauses: Option<&Bound<'_, PyAny>>) -> PyResult<String> {
        let owned = parse_extra_clauses(extra_clauses)?;
        let refs: Vec<(&str, &str)> = owned
            .iter()
            .map(|(n, b)| (n.as_str(), b.as_str()))
            .collect();
        Ok(render_static_protocol(&refs))
    }

    pub fn close(&self, py: Python<'_>) {
        let rt = self.rt.clone();
        let inner = self.inner.clone();
        py.allow_threads(|| rt.block_on(inner.close()));
    }
}

#[pyfunction]
#[pyo3(signature = (extra_clauses=None))]
pub fn static_protocol(extra_clauses: Option<&Bound<'_, PyAny>>) -> PyResult<String> {
    let owned = parse_extra_clauses(extra_clauses)?;
    let refs: Vec<(&str, &str)> = owned
        .iter()
        .map(|(n, b)| (n.as_str(), b.as_str()))
        .collect();
    Ok(render_static_protocol(&refs))
}

#[pyfunction]
pub fn context_tx_tool_spec<'py>(py: Python<'py>) -> PyResult<Bound<'py, PyAny>> {
    let spec = morphize_context::protocol::context_tx_tool_spec();
    let dict = PyDict::new(py);
    dict.set_item("name", spec.name)?;
    dict.set_item("description", spec.description)?;
    dict.set_item("parameter_description", spec.parameter_description)?;
    Ok(dict.into_any())
}

#[pyfunction]
pub fn recall_tool_spec<'py>(py: Python<'py>) -> PyResult<Bound<'py, PyAny>> {
    let spec = morphize_context::protocol::recall_tool_spec();
    let dict = PyDict::new(py);
    dict.set_item("name", spec.name)?;
    dict.set_item("description", spec.description)?;
    dict.set_item("parameter_description", spec.parameter_description)?;
    Ok(dict.into_any())
}

#[pymodule]
fn _native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<PyMorphizeEngine>()?;
    m.add_function(wrap_pyfunction!(static_protocol, m)?)?;
    m.add_function(wrap_pyfunction!(context_tx_tool_spec, m)?)?;
    m.add_function(wrap_pyfunction!(recall_tool_spec, m)?)?;
    Ok(())
}
