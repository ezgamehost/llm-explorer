use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use futures_util::StreamExt;
use keyring::{Entry, Error as KeyringError};
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION},
    Url,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Window};
use tokio::time::timeout;

static RUN_CANCELLATIONS: OnceLock<Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>> = OnceLock::new();
const MAX_ERROR_BODY_CHARS: usize = 4096;
const MAX_ERROR_BODY_BYTES: usize = 16 * 1024;
const KEYCHAIN_SERVICE: &str = "com.ezgamehost.llm-explorer";
const RUN_SEND_TIMEOUT: Duration = Duration::from_secs(30);
const RUN_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const RUN_STREAM_MAX_DURATION: Duration = Duration::from_secs(300);

fn cancellations() -> &'static Arc<Mutex<HashMap<String, Arc<AtomicBool>>>> {
    RUN_CANCELLATIONS.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiError {
    message: String,
    code: String,
}

impl ApiError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: "bad_request".to_string(),
        }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: "internal".to_string(),
        }
    }
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct HeaderInput {
    key: String,
    value: String,
    #[serde(default)]
    enabled: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ChatMessage {
    role: String,
    content: String,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct GenerationParams {
    temperature: Option<f32>,
    max_tokens: Option<u32>,
    top_p: Option<f32>,
    presence_penalty: Option<f32>,
    frequency_penalty: Option<f32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StreamRunRequest {
    run_id: String,
    profile_id: String,
    endpoint_url: String,
    model: String,
    messages: Vec<ChatMessage>,
    #[serde(default)]
    custom_headers: Vec<HeaderInput>,
    params: Option<GenerationParams>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FetchModelsRequest {
    profile_id: String,
    endpoint_url: String,
    models_url_override: Option<String>,
    #[serde(default)]
    custom_headers: Vec<HeaderInput>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartRunResponse {
    run_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FetchModelsResponse {
    models: Vec<String>,
    models_url: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct Usage {
    prompt_tokens: Option<u32>,
    completion_tokens: Option<u32>,
    total_tokens: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunStartedEvent {
    run_id: String,
    started_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunDeltaEvent {
    run_id: String,
    delta: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunCompletedEvent {
    run_id: String,
    output: String,
    latency_ms: u128,
    status_code: Option<u16>,
    usage: Option<Usage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunErrorEvent {
    run_id: String,
    message: String,
    status_code: Option<u16>,
    body: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunCancelledEvent {
    run_id: String,
}

fn derive_models_url(endpoint_url: &str) -> String {
    let trimmed = endpoint_url.trim_end_matches('/');

    if let Some(base) = trimmed.strip_suffix("/chat/completions") {
        return format!("{base}/models");
    }

    format!("{trimmed}/models")
}

fn is_sensitive_header_key(key: &str) -> bool {
    matches!(
        key.trim().to_ascii_lowercase().as_str(),
        "authorization" | "proxy-authorization" | "cookie" | "set-cookie"
    )
}

fn truncate_error_body(body: String) -> Option<String> {
    if body.is_empty() {
        return None;
    }

    let mut chars = body.chars();
    let head = chars.by_ref().take(MAX_ERROR_BODY_CHARS).collect::<String>();
    if chars.next().is_some() {
        Some(format!("{head}\n\n[error body truncated]"))
    } else {
        Some(head)
    }
}

async fn read_error_body_limited(response: reqwest::Response) -> Option<String> {
    let mut collected: Vec<u8> = Vec::new();
    let mut stream = response.bytes_stream();
    let mut truncated = false;

    while let Some(next_chunk) = stream.next().await {
        let chunk = match next_chunk {
            Ok(chunk) => chunk,
            Err(_) => break,
        };

        if collected.len() >= MAX_ERROR_BODY_BYTES {
            truncated = true;
            break;
        }

        let remaining = MAX_ERROR_BODY_BYTES - collected.len();
        if chunk.len() > remaining {
            collected.extend_from_slice(&chunk[..remaining]);
            truncated = true;
            break;
        }

        collected.extend_from_slice(&chunk);
    }

    if collected.is_empty() {
        return None;
    }

    let mut text = String::from_utf8_lossy(&collected).to_string();
    if truncated {
        text.push_str("\n\n[error body truncated]");
    }

    truncate_error_body(text)
}

fn validate_stream_completion(saw_stream_payload: bool, saw_done_marker: bool) -> Result<(), &'static str> {
    if !saw_stream_payload {
        return Err("Upstream stream ended without valid SSE payload");
    }
    if !saw_done_marker {
        return Err("Upstream stream ended before [DONE] marker");
    }
    Ok(())
}

fn send_timed_out(started_at: Instant) -> bool {
    started_at.elapsed() > RUN_SEND_TIMEOUT
}

fn stream_idle_timed_out(last_activity_at: Instant) -> bool {
    last_activity_at.elapsed() > RUN_STREAM_IDLE_TIMEOUT
}

fn stream_duration_timed_out(stream_started_at: Instant) -> bool {
    stream_started_at.elapsed() > RUN_STREAM_MAX_DURATION
}

fn validate_endpoint_url(raw: &str) -> Result<Url, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("Endpoint URL is required"));
    }

    let parsed = Url::parse(trimmed)
        .map_err(|error| ApiError::bad_request(format!("Invalid endpoint URL: {error}")))?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApiError::bad_request(
            "Endpoint URL must not include embedded credentials",
        ));
    }

    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" => {
            let host = parsed.host_str().unwrap_or_default();
            if host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1" {
                Ok(parsed)
            } else {
                Err(ApiError::bad_request(
                    "Only https endpoints are allowed (except localhost over http)",
                ))
            }
        }
        _ => Err(ApiError::bad_request(
            "Only https endpoints are allowed (except localhost over http)",
        )),
    }
}

fn normalize_profile_id(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("profileId is required"));
    }
    Ok(trimmed.to_string())
}

fn keychain_account_for_profile(profile_id: &str) -> String {
    format!("profile:{profile_id}:bearer_token")
}

fn keychain_entry(profile_id: &str) -> Result<Entry, ApiError> {
    Entry::new(KEYCHAIN_SERVICE, &keychain_account_for_profile(profile_id))
        .map_err(|error| ApiError::internal(format!("Failed to access system keychain: {error}")))
}

fn keychain_set_token(profile_id: &str, token: &str) -> Result<(), ApiError> {
    if token.trim().is_empty() {
        return Err(ApiError::bad_request("Token is required"));
    }

    keychain_entry(profile_id)?
        .set_password(token.trim())
        .map_err(|error| ApiError::internal(format!("Failed to store token in system keychain: {error}")))
}

fn keychain_get_token(profile_id: &str) -> Result<Option<String>, ApiError> {
    match keychain_entry(profile_id)?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(error) => Err(ApiError::internal(format!(
            "Failed to read token from system keychain: {error}"
        ))),
    }
}

fn keychain_clear_token(profile_id: &str) -> Result<(), ApiError> {
    match keychain_entry(profile_id)?.delete_password() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(error) => Err(ApiError::internal(format!(
            "Failed to remove token from system keychain: {error}"
        ))),
    }
}

fn build_headers(
    bearer_token: Option<&str>,
    custom_headers: &[HeaderInput],
) -> Result<HeaderMap, ApiError> {
    let mut headers = HeaderMap::new();

    if let Some(token) = bearer_token {
        if !token.trim().is_empty() {
            let value = format!("Bearer {}", token.trim());
            let header_value = HeaderValue::from_str(&value)
                .map_err(|_| ApiError::bad_request("Invalid bearer token"))?;
            headers.insert(AUTHORIZATION, header_value);
        }
    }

    for header in custom_headers {
        if !header.enabled {
            continue;
        }

        let key = header.key.trim();
        if key.is_empty() {
            continue;
        }

        if is_sensitive_header_key(key) {
            return Err(ApiError::bad_request(
                "Sensitive auth/cookie headers are blocked. Use the keychain token for authorization.",
            ));
        }

        let name = HeaderName::from_bytes(key.as_bytes())
            .map_err(|_| ApiError::bad_request(format!("Invalid header key: {key}")))?;
        let value = HeaderValue::from_str(header.value.trim())
            .map_err(|_| ApiError::bad_request(format!("Invalid header value for: {key}")))?;
        headers.insert(name, value);
    }

    Ok(headers)
}

fn parse_usage(value: &Value) -> Option<Usage> {
    let usage = value.get("usage")?;
    Some(Usage {
        prompt_tokens: usage
            .get("prompt_tokens")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        completion_tokens: usage
            .get("completion_tokens")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        total_tokens: usage
            .get("total_tokens")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
    })
}

fn parse_stream_delta(value: &Value) -> Option<String> {
    if let Some(delta) = value
        .pointer("/choices/0/delta/content")
        .and_then(Value::as_str)
        .map(ToString::to_string)
    {
        return Some(delta);
    }

    if let Some(text) = value
        .pointer("/choices/0/text")
        .and_then(Value::as_str)
        .map(ToString::to_string)
    {
        return Some(text);
    }

    None
}

fn run_error_event(run_id: &str, message: impl Into<String>) -> RunErrorEvent {
    RunErrorEvent {
        run_id: run_id.to_string(),
        message: message.into(),
        status_code: None,
        body: None,
    }
}

fn emit_cancelled(window: &Window, run_id: &str) {
    let _ = window.emit(
        "llm://run-cancelled",
        RunCancelledEvent {
            run_id: run_id.to_string(),
        },
    );
}

async fn process_stream_run(window: Window, req: StreamRunRequest, cancel_flag: Arc<AtomicBool>) {
    let run_id = req.run_id.clone();
    let started_at = Utc::now().to_rfc3339();
    let started_at_instant = Instant::now();

    let _ = window.emit(
        "llm://run-started",
        RunStartedEvent {
            run_id: run_id.clone(),
            started_at,
        },
    );

    let endpoint_url = match validate_endpoint_url(&req.endpoint_url) {
        Ok(url) => url,
        Err(error) => {
            let _ = window.emit(
                "llm://run-error",
                RunErrorEvent {
                    run_id: run_id.clone(),
                    message: error.message,
                    status_code: None,
                    body: None,
                },
            );
            return;
        }
    };

    if req.model.trim().is_empty() {
        let _ = window.emit(
            "llm://run-error",
            run_error_event(&run_id, "Model is required"),
        );
        return;
    }

    if req.messages.is_empty() {
        let _ = window.emit(
            "llm://run-error",
            run_error_event(&run_id, "At least one message is required"),
        );
        return;
    }

    let profile_id = match normalize_profile_id(&req.profile_id) {
        Ok(profile_id) => profile_id,
        Err(error) => {
            let _ = window.emit(
                "llm://run-error",
                RunErrorEvent {
                    run_id: run_id.clone(),
                    message: error.message,
                    status_code: None,
                    body: None,
                },
            );
            return;
        }
    };

    let bearer_token = match keychain_get_token(&profile_id) {
        Ok(token) => token,
        Err(error) => {
            let _ = window.emit(
                "llm://run-error",
                RunErrorEvent {
                    run_id: run_id.clone(),
                    message: error.message,
                    status_code: None,
                    body: None,
                },
            );
            return;
        }
    };

    let headers = match build_headers(bearer_token.as_deref(), &req.custom_headers) {
        Ok(headers) => headers,
        Err(err) => {
            let _ = window.emit(
                "llm://run-error",
                RunErrorEvent {
                    run_id: run_id.clone(),
                    message: err.message,
                    status_code: None,
                    body: None,
                },
            );
            return;
        }
    };

    let mut payload = json!({
        "model": req.model,
        "messages": req.messages,
        "stream": true,
    });

    if let Some(params) = req.params {
        if let Some(v) = params.temperature {
            payload["temperature"] = json!(v);
        }
        if let Some(v) = params.max_tokens {
            payload["max_tokens"] = json!(v);
        }
        if let Some(v) = params.top_p {
            payload["top_p"] = json!(v);
        }
        if let Some(v) = params.presence_penalty {
            payload["presence_penalty"] = json!(v);
        }
        if let Some(v) = params.frequency_penalty {
            payload["frequency_penalty"] = json!(v);
        }
    }

    let client = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            let _ = window.emit(
                "llm://run-error",
                run_error_event(&run_id, format!("Failed to initialize HTTP client: {error}")),
            );
            return;
        }
    };

    let mut send_future = Box::pin(
        client
            .post(endpoint_url)
            .headers(headers)
            .json(&payload)
            .send(),
    );
    let send_started_at = Instant::now();

    let response = loop {
        if cancel_flag.load(Ordering::Relaxed) {
            emit_cancelled(&window, &run_id);
            return;
        }

        if send_timed_out(send_started_at) {
            let _ = window.emit(
                "llm://run-error",
                run_error_event(&run_id, "Request timed out while connecting to upstream"),
            );
            return;
        }

        match timeout(Duration::from_millis(250), &mut send_future).await {
            Ok(result) => break result,
            Err(_) => continue,
        }
    };

    let response = match response {
        Ok(response) => response,
        Err(error) => {
            let _ = window.emit(
                "llm://run-error",
                run_error_event(&run_id, format!("Network error: {error}")),
            );
            return;
        }
    };

    let status = response.status();
    let status_code = Some(status.as_u16());

    if !status.is_success() {
        let body = read_error_body_limited(response).await;
        let _ = window.emit(
            "llm://run-error",
            RunErrorEvent {
                run_id,
                message: format!("Request failed with status {}", status),
                status_code,
                body,
            },
        );
        return;
    }

    let mut output = String::new();
    let mut usage: Option<Usage> = None;
    let mut buffer = String::new();
    let mut stream = response.bytes_stream();
    let mut saw_stream_payload = false;
    let stream_started_at = Instant::now();
    let mut last_stream_activity_at = Instant::now();

    loop {
        if cancel_flag.load(Ordering::Relaxed) {
            emit_cancelled(&window, &run_id);
            return;
        }

        if stream_duration_timed_out(stream_started_at) {
            let _ = window.emit(
                "llm://run-error",
                run_error_event(&run_id, "Upstream stream exceeded maximum duration"),
            );
            return;
        }

        if stream_idle_timed_out(last_stream_activity_at) {
            let _ = window.emit(
                "llm://run-error",
                run_error_event(&run_id, "Upstream stream timed out while waiting for data"),
            );
            return;
        }

        let next = match timeout(Duration::from_millis(250), stream.next()).await {
            Ok(next) => next,
            Err(_) => continue,
        };

        let Some(next_chunk) = next else {
            break;
        };

        last_stream_activity_at = Instant::now();

        let chunk = match next_chunk {
            Ok(chunk) => chunk,
            Err(error) => {
                let _ = window.emit(
                    "llm://run-error",
                    run_error_event(&run_id, format!("Stream error: {error}")),
                );
                return;
            }
        };

        let text_chunk = String::from_utf8_lossy(&chunk);
        buffer.push_str(&text_chunk);

        let mut lines = buffer
            .split('\n')
            .map(ToString::to_string)
            .collect::<Vec<String>>();
        buffer = lines.pop().unwrap_or_default();

        for raw_line in lines {
            let line = raw_line.trim_end_matches('\r').trim();
            if line.is_empty() || !line.starts_with("data:") {
                continue;
            }

            let data = line.trim_start_matches("data:").trim();
            if data.is_empty() {
                continue;
            }

            if data == "[DONE]" {
                let _ = window.emit(
                    "llm://run-completed",
                    RunCompletedEvent {
                        run_id: run_id.clone(),
                        output: output.clone(),
                        latency_ms: started_at_instant.elapsed().as_millis(),
                        status_code,
                        usage,
                    },
                );
                return;
            }

            let parsed = match serde_json::from_str::<Value>(data) {
                Ok(value) => value,
                Err(_) => {
                    let _ = window.emit(
                        "llm://run-error",
                        RunErrorEvent {
                            run_id: run_id.clone(),
                            message: "Invalid SSE payload from upstream".to_string(),
                            status_code,
                            body: None,
                        },
                    );
                    return;
                }
            };

            saw_stream_payload = true;

            if usage.is_none() {
                usage = parse_usage(&parsed);
            }

            if let Some(delta) = parse_stream_delta(&parsed) {
                output.push_str(&delta);
                let _ = window.emit(
                    "llm://run-delta",
                    RunDeltaEvent {
                        run_id: run_id.clone(),
                        delta,
                    },
                );
            }
        }
    }

    let trailing_line = buffer.trim_end_matches('\r').trim();
    if trailing_line.starts_with("data:") {
        let data = trailing_line.trim_start_matches("data:").trim();
        if data == "[DONE]" {
            let _ = window.emit(
                "llm://run-completed",
                RunCompletedEvent {
                    run_id,
                    output,
                    latency_ms: started_at_instant.elapsed().as_millis(),
                    status_code,
                    usage,
                },
            );
            return;
        }

        if !data.is_empty() {
            let parsed = match serde_json::from_str::<Value>(data) {
                Ok(value) => value,
                Err(_) => {
                    let _ = window.emit(
                        "llm://run-error",
                        RunErrorEvent {
                            run_id,
                            message: "Invalid trailing SSE payload from upstream".to_string(),
                            status_code,
                            body: None,
                        },
                    );
                    return;
                }
            };

            saw_stream_payload = true;
            if let Some(delta) = parse_stream_delta(&parsed) {
                output.push_str(&delta);
                let _ = window.emit(
                    "llm://run-delta",
                    RunDeltaEvent {
                        run_id: run_id.clone(),
                        delta,
                    },
                );
            }
        }
    }

    if let Err(message) = validate_stream_completion(saw_stream_payload, false) {
        let _ = window.emit(
            "llm://run-error",
            RunErrorEvent {
                run_id,
                message: message.to_string(),
                status_code,
                body: None,
            },
        );
        return;
    }
}

#[tauri::command]
async fn fetch_models(req: FetchModelsRequest) -> Result<FetchModelsResponse, ApiError> {
    let profile_id = normalize_profile_id(&req.profile_id)?;
    let endpoint_url = validate_endpoint_url(&req.endpoint_url)?;

    let models_url = if let Some(override_url) = req.models_url_override.as_ref() {
        if override_url.trim().is_empty() {
            derive_models_url(endpoint_url.as_str())
        } else {
            validate_endpoint_url(override_url)?.to_string()
        }
    } else {
        derive_models_url(endpoint_url.as_str())
    };

    let bearer_token = keychain_get_token(&profile_id)?;
    let headers = build_headers(bearer_token.as_deref(), &req.custom_headers)?;

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|error| ApiError::internal(format!("Failed to initialize HTTP client: {error}")))?;

    let response = client
        .get(&models_url)
        .headers(headers)
        .send()
        .await
        .map_err(|error| ApiError::internal(format!("Network error: {error}")))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = read_error_body_limited(response).await;
        return Err(ApiError {
            message: if let Some(body) = body {
                format!("Failed to fetch models ({status}): {body}")
            } else {
                format!("Failed to fetch models ({status})")
            },
            code: "upstream_error".to_string(),
        });
    }

    let payload = response
        .json::<Value>()
        .await
        .map_err(|error| ApiError::internal(format!("Invalid JSON from models endpoint: {error}")))?;

    let mut models = payload
        .get("data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str).map(ToString::to_string))
                .collect::<Vec<String>>()
        })
        .unwrap_or_default();

    if models.is_empty() {
        models = payload
            .get("models")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect::<Vec<String>>()
            })
            .unwrap_or_default();
    }

    if models.is_empty() {
        return Err(ApiError {
            message: "No model IDs found in models response".to_string(),
            code: "invalid_upstream_response".to_string(),
        });
    }

    Ok(FetchModelsResponse { models, models_url })
}

#[tauri::command]
fn set_bearer_token(profile_id: String, token: String) -> Result<(), ApiError> {
    let profile_id = normalize_profile_id(&profile_id)?;
    keychain_set_token(&profile_id, &token)
}

#[tauri::command]
fn get_bearer_token(profile_id: String) -> Result<Option<String>, ApiError> {
    let profile_id = normalize_profile_id(&profile_id)?;
    keychain_get_token(&profile_id)
}

#[tauri::command]
fn clear_bearer_token(profile_id: String) -> Result<(), ApiError> {
    let profile_id = normalize_profile_id(&profile_id)?;
    keychain_clear_token(&profile_id)
}

#[tauri::command]
async fn start_stream_run(window: Window, req: StreamRunRequest) -> Result<StartRunResponse, ApiError> {
    if req.run_id.trim().is_empty() {
        return Err(ApiError::bad_request("runId is required"));
    }
    normalize_profile_id(&req.profile_id)?;

    let run_id = req.run_id.clone();
    let cancel_flag = Arc::new(AtomicBool::new(false));

    {
        let mut guard = cancellations()
            .lock()
            .map_err(|_| ApiError::internal("Cancellation map lock poisoned"))?;
        if guard.contains_key(&run_id) {
            return Err(ApiError::bad_request("runId is already in use"));
        }
        guard.insert(run_id.clone(), cancel_flag.clone());
    }

    let run_id_for_response = run_id.clone();

    tauri::async_runtime::spawn(async move {
        process_stream_run(window, req, cancel_flag).await;

        if let Ok(mut guard) = cancellations().lock() {
            let _ = guard.remove(&run_id);
        }
    });

    Ok(StartRunResponse {
        run_id: run_id_for_response,
    })
}

#[tauri::command]
fn cancel_stream_run(run_id: String) -> Result<(), ApiError> {
    if run_id.trim().is_empty() {
        return Err(ApiError::bad_request("runId is required"));
    }

    let flag = cancellations()
        .lock()
        .map_err(|_| ApiError::internal("Cancellation map lock poisoned"))?
        .get(&run_id)
        .cloned();

    if let Some(flag) = flag {
        flag.store(true, Ordering::Relaxed);
    }

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            fetch_models,
            set_bearer_token,
            get_bearer_token,
            clear_bearer_token,
            start_stream_run,
            cancel_stream_run,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_models_url_for_chat_completions() {
        let url =
            derive_models_url("https://gateway.ai.cloudflare.com/v1/acct/gw/openai/chat/completions");
        assert_eq!(url, "https://gateway.ai.cloudflare.com/v1/acct/gw/openai/models");
    }

    #[test]
    fn validate_endpoint_url_requires_https_except_localhost() {
        assert!(validate_endpoint_url("https://example.com/v1/chat/completions").is_ok());
        assert!(validate_endpoint_url("http://localhost:8787/v1/chat/completions").is_ok());
        assert!(validate_endpoint_url("http://example.com/v1/chat/completions").is_err());
    }

    #[test]
    fn validate_endpoint_url_rejects_embedded_credentials() {
        assert!(validate_endpoint_url("https://user:pass@example.com/v1/chat/completions").is_err());
        assert!(validate_endpoint_url("https://user@example.com/v1/chat/completions").is_err());
    }

    #[test]
    fn sensitive_headers_are_rejected() {
        let headers = vec![HeaderInput {
            key: "Authorization".to_string(),
            value: "Bearer x".to_string(),
            enabled: true,
        }];
        assert!(build_headers(None, &headers).is_err());
    }

    #[test]
    fn stream_completion_requires_done_marker() {
        assert!(validate_stream_completion(true, false).is_err());
        assert!(validate_stream_completion(true, true).is_ok());
        assert!(validate_stream_completion(false, false).is_err());
    }

    #[test]
    fn timeout_helpers_identify_elapsed_limits() {
        let long_ago = Instant::now() - Duration::from_secs(600);
        let recent = Instant::now();

        assert!(send_timed_out(long_ago));
        assert!(stream_idle_timed_out(long_ago));
        assert!(stream_duration_timed_out(long_ago));

        assert!(!send_timed_out(recent));
        assert!(!stream_idle_timed_out(recent));
        assert!(!stream_duration_timed_out(recent));
    }
}
