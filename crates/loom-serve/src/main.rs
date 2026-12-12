//! Localhost preview of the Signal Loom indexer.
//!
//! The desktop app talks to the same crate through Tauri. This process exists
//! so `npm run dev:preview` can exercise the UI in a browser. It binds to
//! 127.0.0.1 only and is not a network service.

use loom_core::{
    Engine, Error, ErrorKind, Export, MathChannel, ProjectView, Query, StepDir, ThresholdTrigger,
};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::env;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

const MAX_BODY: usize = 32 * 1024 * 1024;
const WORKER_THREADS: usize = 8;
const VERSION: &str = concat!("loom-serve ", env!("CARGO_PKG_VERSION"));
const USAGE: &str = "\
usage:
  loom-serve [--port PORT] [--log FILE [--dbc FILE[@CHANNEL] ...]] [--project FILE]
  loom-serve --help | --version

options:
  --port PORT           Loopback HTTP port on 127.0.0.1 (default: 43128)
  --log FILE            Pre-open a local recording (including multi-GB files) at startup
  --dbc FILE[@CHANNEL]  Load a Vector .dbc or .map.json (repeatable; channel 0..255)
  --project FILE        Pre-open a .loom project file at startup";

struct ServeConfig {
    port: u16,
    log: Option<PathBuf>,
    dbcs: Vec<(PathBuf, u8)>,
    project: Option<PathBuf>,
}

fn main() {
    let config = match parse_cli(env::args().skip(1)) {
        Ok(CliOutcome::Run(cfg)) => cfg,
        Ok(CliOutcome::Print(text)) => {
            println!("{text}");
            return;
        }
        Err(msg) => {
            eprintln!("{msg}");
            std::process::exit(2);
        }
    };
    let addr = format!("127.0.0.1:{}", config.port);
    let server = Arc::new(Server::http(&addr).unwrap_or_else(|err| {
        eprintln!("loom-serve could not bind {addr}: {err}");
        std::process::exit(1);
    }));
    let engine = Arc::new(Engine::new());
    start_initial_job(&engine, config);
    eprintln!("signal-loom engine listening on http://{addr}");
    let mut workers = Vec::with_capacity(WORKER_THREADS);
    for _ in 0..WORKER_THREADS {
        let server = Arc::clone(&server);
        let engine = Arc::clone(&engine);
        workers.push(std::thread::spawn(move || {
            for mut request in server.incoming_requests() {
                let response = dispatch(&engine, &mut request);
                let _ = request.respond(response);
            }
        }));
    }
    for worker in workers {
        let _ = worker.join();
    }
}

enum CliOutcome {
    Run(ServeConfig),
    Print(String),
}

fn default_port() -> u16 {
    env::var("LOOM_ENGINE_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .filter(|&port| port > 0)
        .unwrap_or(43128)
}

fn parse_cli<I>(args: I) -> Result<CliOutcome, String>
where
    I: IntoIterator<Item = String>,
{
    let mut port = default_port();
    let mut log = None;
    let mut dbcs = Vec::new();
    let mut project = None;
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" | "-h" => return Ok(CliOutcome::Print(USAGE.to_string())),
            "--version" | "-V" => return Ok(CliOutcome::Print(VERSION.to_string())),
            "--port" => {
                let value = args
                    .next()
                    .ok_or_else(|| format!("--port needs a number\n{USAGE}"))?;
                port = value
                    .parse()
                    .map_err(|_| format!("bad port {value}\n{USAGE}"))?;
            }
            "--log" => {
                let value = args
                    .next()
                    .ok_or_else(|| format!("--log needs a file path\n{USAGE}"))?;
                if log.is_some() {
                    return Err(format!("--log was given twice\n{USAGE}"));
                }
                log = Some(PathBuf::from(value));
            }
            "--dbc" => {
                let value = args
                    .next()
                    .ok_or_else(|| format!("--dbc needs a file path\n{USAGE}"))?;
                dbcs.push(split_dbc_arg(&value)?);
            }
            "--project" => {
                let value = args
                    .next()
                    .ok_or_else(|| format!("--project needs a file path\n{USAGE}"))?;
                if project.is_some() {
                    return Err(format!("--project was given twice\n{USAGE}"));
                }
                project = Some(PathBuf::from(value));
            }
            other => return Err(format!("unknown argument {other}\n{USAGE}")),
        }
    }
    if project.is_some() && (log.is_some() || !dbcs.is_empty()) {
        return Err(format!(
            "--project cannot be combined with --log or --dbc\n{USAGE}"
        ));
    }
    if log.is_none() && !dbcs.is_empty() {
        return Err(format!("--dbc requires --log\n{USAGE}"));
    }
    Ok(CliOutcome::Run(ServeConfig {
        port,
        log,
        dbcs,
        project,
    }))
}

fn split_dbc_arg(arg: &str) -> Result<(PathBuf, u8), String> {
    if let Some((file, ch)) = arg.rsplit_once('@') {
        if !file.is_empty() && !ch.is_empty() && ch.bytes().all(|b| b.is_ascii_digit()) {
            let val: u16 = ch
                .parse()
                .map_err(|_| format!("--dbc channel in {arg} is not an integer\n{USAGE}"))?;
            let ch = u8::try_from(val)
                .map_err(|_| format!("--dbc channel {val} is not between 0 and 255\n{USAGE}"))?;
            return Ok((PathBuf::from(file), ch));
        }
    }
    Ok((PathBuf::from(arg), 0))
}

fn start_initial_job(engine: &Arc<Engine>, config: ServeConfig) {
    if let Some(project) = config.project {
        if let Err(err) = engine.begin_project_file(project) {
            eprintln!("startup --project failed: {err}");
        }
        return;
    }
    let Some(log_path) = config.log else {
        return;
    };
    let dbcs = config.dbcs;
    if let Err(err) = engine.begin(move |session, control| {
        if dbcs.is_empty() {
            session.open_path_controlled(&log_path, Some(control))?;
        } else {
            session.preload_maps(&dbcs)?;
            session.open_path_keeping_map_controlled(&log_path, Some(control))?;
        }
        Ok(())
    }) {
        eprintln!("startup job failed: {err}");
    }
}

fn dispatch(engine: &Arc<Engine>, request: &mut Request) -> Response<std::io::Cursor<Vec<u8>>> {
    // The UI reaches this process through the Vite proxy, so every legitimate
    // request is same-origin. Refuse other sites and DNS-rebound hostnames.
    if !header(request, "host").is_some_and(|host| is_loopback_authority(&host))
        || header(request, "origin").is_some_and(|origin| !is_loopback_origin(&origin))
    {
        return error(
            403,
            &Error::invalid("only the local Signal Loom UI may call this engine"),
        );
    }
    let path = request.url().split('?').next().unwrap_or("/").to_string();
    let method = request.method().clone();
    let filename = header(request, "x-filename");
    let body = match read_body(request) {
        Ok(body) => body,
        Err(err) => return fail(&err),
    };
    if body.len() > MAX_BODY {
        return error(413, &Error::invalid("upload is larger than 32MB"));
    }

    answer(route(engine, method, &path, filename, body))
}

fn answer(result: Result<Vec<u8>, Error>) -> Response<std::io::Cursor<Vec<u8>>> {
    match result {
        Ok(bytes) => respond(200, bytes),
        Err(err) => fail(&err),
    }
}

/// The one place an error kind becomes an HTTP status.
///
/// A missing log, signal or file is 404. Input the caller can fix is 400.
/// Cancelled is 409: the request was valid, but a cancel overtook it.
/// Failed I/O and engine faults are 500.
fn status_for(kind: ErrorKind) -> u16 {
    match kind {
        ErrorKind::NotFound => 404,
        ErrorKind::Invalid | ErrorKind::Parse | ErrorKind::Binary => 400,
        ErrorKind::Cancelled => 409,
        ErrorKind::Io | ErrorKind::Internal => 500,
    }
}

/// Answer one request. `body` is moved into the session when it is an upload.
fn route(
    engine: &Arc<Engine>,
    method: Method,
    path: &str,
    filename: Option<String>,
    body: Vec<u8>,
) -> Result<Vec<u8>, Error> {
    // Job endpoints must not wait for the session lock a running job holds.
    match (&method, path) {
        (Method::Get, "/api/health") => return Ok(br#"{"ok":true}"#.to_vec()),
        (Method::Post, "/api/begin-open") => {
            let req: PathBody = parse_json(&body)?;
            return begin(engine, move |session, control| {
                session
                    .open_path_controlled(PathBuf::from(req.path).as_path(), Some(control))
                    .map(|_| ())
            });
        }
        (Method::Post, "/api/begin-map") => {
            let req: PathBody = parse_json(&body)?;
            return begin(engine, move |session, control| {
                session
                    .open_map_path_controlled(PathBuf::from(req.path).as_path(), Some(control))
                    .map(|_| ())
            });
        }
        (Method::Post, "/api/begin-add-map") => {
            let req: AddMapBody = parse_json(&body)?;
            return begin(engine, move |session, control| {
                session
                    .add_map_path_controlled(
                        PathBuf::from(req.path).as_path(),
                        req.channel,
                        Some(control),
                    )
                    .map(|_| ())
            });
        }
        (Method::Post, "/api/begin-compare") => {
            let req: PathBody = parse_json(&body)?;
            return begin(engine, move |session, control| {
                session
                    .open_compare_path_controlled(PathBuf::from(req.path).as_path(), Some(control))
                    .map(|_| ())
            });
        }
        (Method::Post, "/api/begin-project") => {
            let req: PathBody = parse_json(&body)?;
            return started(engine.begin_project_file(PathBuf::from(req.path)));
        }
        (Method::Post, "/api/begin-project-json") => {
            let req: ProjectBody = parse_json(&body)?;
            return started(engine.begin_project_json(req.json, req.base_dir.map(PathBuf::from)));
        }
        (Method::Post, "/api/begin-capture") => {
            let req: CaptureBody = parse_json(&body)?;
            return started(engine.begin_capture(req.iface, req.duration_ms));
        }
        (Method::Get | Method::Post, "/api/progress") => {
            return json(&engine.progress(true)?);
        }
        (Method::Post, "/api/cancel") => return json(&engine.cancel()?),
        _ => {}
    }
    match (method, path) {
        (Method::Get, "/api/summary") => json(&engine.read_session(|session| session.summary())?),
        (Method::Post, "/api/judge") => {
            let request_text = std::str::from_utf8(&body)
                .map_err(|_| Error::invalid("judge request body is not UTF-8"))?;
            let verdict = engine.read_session(|session| session.judge_request(request_text))?;
            Ok(verdict.into_bytes())
        }
        (Method::Post, "/api/open-sample") => {
            json(&engine.with_session(|session| session.open_sample())?)
        }
        (Method::Post, "/api/open-bytes") => {
            let name = filename.unwrap_or_else(|| "upload.log".into());
            json(&engine.with_session(|session| session.open_bytes(&name, body))?)
        }
        (Method::Post, "/api/open-map") => {
            let json_text = json_text(&body)?;
            json(&engine.with_session(|session| session.open_map_json(&json_text))?)
        }
        (Method::Post, "/api/add-map") => {
            let req: AddJsonBody = parse_json(&body)?;
            json(&engine.with_session(|session| session.add_map_json(&req.json, req.channel))?)
        }
        (Method::Post, "/api/query") => {
            let query: Query = parse_json(&body)?;
            json(&engine.read_session(|session| session.query(&query))?)
        }
        (Method::Post, "/api/values") => {
            let req: TimeBody = parse_json(&body)?;
            json(&engine.read_session(|session| session.values_at(req.t_us))?)
        }
        (Method::Post, "/api/step") => {
            let req: StepBody = parse_json(&body)?;
            json(&engine.read_session(|session| session.step(req.t_us, req.direction))?)
        }
        (Method::Post, "/api/frame") => {
            let req: TimeBody = parse_json(&body)?;
            json(&engine.read_session(|session| session.frame_at(req.t_us))?)
        }
        (Method::Post, "/api/project-json") => {
            let view: ProjectView = parse_json(&body)?;
            let text = engine.read_session(|session| session.project_json(&view))?;
            json(&ProjectJsonReply { json: &text })
        }
        (Method::Post, "/api/bus") => {
            let req: ExportBody = parse_json(&body)?;
            json(&engine.read_session(|session| session.bus_load(req.t0_us, req.t1_us))?)
        }
        (Method::Post, "/api/stats") => {
            let req: StatsBody = parse_json(&body)?;
            json(&engine.read_session(|session| session.stats(&req.name, req.t0_us, req.t1_us))?)
        }
        (Method::Post, "/api/export-csv") => {
            let req: ExportBody = parse_json(&body)?;
            let export = engine.read_session(|session| {
                session.export_csv_report(&req.names, req.t0_us, req.t1_us)
            })?;
            export_json(&export)
        }
        (Method::Post, "/api/export-slog") => {
            let req: ExportBody = parse_json(&body)?;
            let export =
                engine.read_session(|session| session.export_slog_report(req.t0_us, req.t1_us))?;
            export_json(&export)
        }
        (Method::Post, "/api/math/preview") => {
            #[derive(Deserialize)]
            struct Draft {
                expr: String,
                query: Query,
            }
            let draft: Draft = parse_json(&body)?;
            json(&engine.read_session(|session| session.preview_math(draft.expr, draft.query))?)
        }
        (Method::Post, "/api/math") => {
            let req: MathBody = parse_json(&body)?;
            json(&engine.with_session(|session| session.set_math(req.channels))?)
        }
        (Method::Post, "/api/triggers") => {
            let req: TriggerBody = parse_json(&body)?;
            json(&engine.with_session(|session| session.set_triggers(req.triggers))?)
        }
        (Method::Post, "/api/timeout-factor") => {
            let req: TimeoutBody = parse_json(&body)?;
            json(&engine.with_session(|session| session.set_timeout_factor(req.factor))?)
        }
        (Method::Post, "/api/compare-bytes") => {
            json(&engine.with_session(|session| session.open_compare_bytes(body))?)
        }
        (Method::Post, "/api/compare-offset") => {
            let req: OffsetBody = parse_json(&body)?;
            json(&engine.with_session(|session| {
                session.set_compare_offset(req.offset_us);
                session.summary()
            })?)
        }
        (Method::Post, "/api/compare-clear") => json(&engine.with_session(|session| {
            session.clear_compare();
            session.summary()
        })?),
        _ => Err(Error::not_found(format!("no route for {path}"))),
    }
}

#[derive(Deserialize)]
struct PathBody {
    path: String,
}

#[derive(Deserialize)]
struct AddMapBody {
    path: String,
    #[serde(default)]
    channel: u8,
}

#[derive(Deserialize)]
struct AddJsonBody {
    json: String,
    #[serde(default)]
    channel: u8,
}

fn begin(
    engine: &Arc<Engine>,
    work: impl FnOnce(&mut loom_core::Session, &loom_core::IndexControl) -> loom_core::Result<()>
        + Send
        + 'static,
) -> Result<Vec<u8>, Error> {
    started(engine.begin(work))
}

fn started(result: loom_core::Result<()>) -> Result<Vec<u8>, Error> {
    result?;
    Ok(br#"{"started":true}"#.to_vec())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimeBody {
    #[serde(deserialize_with = "loom_core::deserialize_us")]
    t_us: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StepBody {
    #[serde(deserialize_with = "loom_core::deserialize_us")]
    t_us: u64,
    direction: StepDir,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectBody {
    json: String,
    base_dir: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatsBody {
    name: String,
    #[serde(deserialize_with = "loom_core::deserialize_us")]
    t0_us: u64,
    #[serde(deserialize_with = "loom_core::deserialize_us")]
    t1_us: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportBody {
    #[serde(default)]
    names: Vec<String>,
    #[serde(deserialize_with = "loom_core::deserialize_us")]
    t0_us: u64,
    #[serde(deserialize_with = "loom_core::deserialize_us")]
    t1_us: u64,
}

#[derive(Deserialize)]
struct MathBody {
    channels: Vec<MathChannel>,
}

#[derive(Deserialize)]
struct TriggerBody {
    triggers: Vec<ThresholdTrigger>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptureBody {
    iface: String,
    duration_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OffsetBody {
    offset_us: i64,
}

#[derive(Deserialize)]
struct TimeoutBody {
    factor: f64,
}

/// A map upload is the DBC or map text itself, or `{"json": "<text>"}` around it.
fn json_text(body: &[u8]) -> Result<Cow<'_, str>, Error> {
    if body.first() == Some(&b'{') {
        if let Ok(wrapped) = serde_json::from_slice::<WrappedText>(body) {
            return Ok(wrapped.json);
        }
    }
    std::str::from_utf8(body)
        .map(Cow::Borrowed)
        .map_err(|_| Error::invalid("map is not utf-8"))
}

#[derive(Deserialize)]
struct WrappedText<'a> {
    #[serde(borrow)]
    json: Cow<'a, str>,
}

fn parse_json<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, Error> {
    serde_json::from_slice(body).map_err(|err| Error::invalid(err.to_string()))
}

fn json<T: serde::Serialize>(value: &T) -> Result<Vec<u8>, Error> {
    serde_json::to_vec(value).map_err(|err| Error::internal(err.to_string()))
}

/// An export's text, its data row count, and whether the row cap cut it short.
#[derive(Serialize)]
struct ExportReply<'a> {
    text: &'a str,
    rows: usize,
    truncated: bool,
}

#[derive(Serialize)]
struct ProjectJsonReply<'a> {
    json: &'a str,
}

fn export_json(export: &Export) -> Result<Vec<u8>, Error> {
    json(&ExportReply {
        text: &export.text,
        rows: export.rows,
        truncated: export.truncated,
    })
}

fn read_body(request: &mut Request) -> Result<Vec<u8>, Error> {
    let mut buf = Vec::new();
    request
        .as_reader()
        .take(MAX_BODY as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|err| Error::io("could not read the request body", err))?;
    Ok(buf)
}

fn is_loopback_authority(authority: &str) -> bool {
    let host = match authority.rsplit_once(':') {
        Some((host, port)) if !host.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => host,
        _ => authority,
    };
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "[::1]"
    )
}

fn is_loopback_origin(origin: &str) -> bool {
    origin
        .strip_prefix("http://")
        .is_some_and(is_loopback_authority)
}

fn header(request: &Request, name: &str) -> Option<String> {
    request.headers().iter().find_map(|header| {
        let field = header.field.as_str().as_str();
        if field.eq_ignore_ascii_case(name) {
            Some(header.value.as_str().to_string())
        } else {
            None
        }
    })
}

fn fail(err: &Error) -> Response<std::io::Cursor<Vec<u8>>> {
    error(status_for(err.kind()), err)
}

/// An error reply: `{"kind": "...", "message": "..."}`, the body the desktop app returns too.
fn error(status: u16, err: &Error) -> Response<std::io::Cursor<Vec<u8>>> {
    let body = serde_json::to_vec(err).expect("an error body is two strings");
    respond(status, body)
}

fn respond(status: u16, body: Vec<u8>) -> Response<std::io::Cursor<Vec<u8>>> {
    let mut response = Response::from_data(body).with_status_code(StatusCode(status));
    response.add_header(header_line("Content-Type", "application/json"));
    response
}

fn header_line(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("header")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_export_cut_at_the_row_cap_reports_its_rows_and_the_cut() {
        let export = Export {
            text: "t_us,A\n0,1.000000\n".into(),
            rows: 500_000,
            truncated: true,
        };
        let body = export_json(&export).unwrap();
        let reply: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            reply,
            serde_json::json!({ "text": "t_us,A\n0,1.000000\n", "rows": 500000, "truncated": true })
        );
    }

    const LOG: &str = "SLOGv1
F 0 1A0 800C881378640000
F 10000 1A0 800C881378640000
";

    fn call(
        engine: &Arc<Engine>,
        path: &str,
        filename: Option<&str>,
        body: Vec<u8>,
    ) -> serde_json::Value {
        let bytes = route(engine, Method::Post, path, filename.map(String::from), body).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn an_uploaded_log_opens_and_a_second_upload_becomes_the_compare_log() {
        let engine = Arc::new(Engine::new());
        let reply = call(
            &engine,
            "/api/open-bytes",
            Some("drive.slog"),
            LOG.as_bytes().to_vec(),
        );
        assert_eq!(reply["logLabel"], "drive.slog");
        assert_eq!(reply["frameCount"], 2);

        let reply = call(&engine, "/api/compare-bytes", None, LOG.as_bytes().to_vec());
        assert_eq!(reply["frameCount"], 2);
        assert_eq!(reply["logLabel"], "drive.slog");
    }

    #[test]
    fn a_map_upload_is_raw_text_or_wrapped_in_json() {
        assert_eq!(json_text(br#"{"json":"a \"b\""}"#).unwrap(), "a \"b\"");
        assert_eq!(
            json_text(br#"{"name":"bare map","json":7}"#).unwrap(),
            r#"{"name":"bare map","json":7}"#
        );
        assert_eq!(json_text(b"VERSION \"\"").unwrap(), "VERSION \"\"");
        assert!(json_text(&[0xFF, 0xFE]).is_err());
    }

    #[test]
    fn a_project_opens_through_the_job_routes_and_reports_its_summary() {
        let engine = Arc::new(Engine::new());
        let project = serde_json::json!({
            "format": "signal-loom",
            "version": 1,
            "logPath": std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../fixtures/cluster_drive.slog"),
            "view": { "playheadUs": 0, "spanUs": 1_000_000, "plotted": [] },
        });
        let body = serde_json::json!({ "json": project.to_string() }).to_string();
        let reply = call(&engine, "/api/begin-project-json", None, body.into_bytes());
        assert_eq!(reply, serde_json::json!({ "started": true }));

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let status = loop {
            let status = call(&engine, "/api/progress", None, Vec::new());
            if status["done"] == true {
                break status;
            }
            assert!(std::time::Instant::now() < deadline, "job never finished");
            std::thread::sleep(std::time::Duration::from_millis(5));
        };
        assert_eq!(status["error"], serde_json::Value::Null);
        assert_eq!(status["summary"]["logLabel"], "cluster_drive.slog");
        assert_eq!(status["project"]["warnings"], serde_json::json!([]));
    }

    fn answered(result: Result<Vec<u8>, Error>) -> (u16, serde_json::Value) {
        let response = answer(result);
        let status = response.status_code().0;
        let mut body = String::new();
        response.into_reader().read_to_string(&mut body).unwrap();
        (status, serde_json::from_str(&body).unwrap())
    }

    fn post(engine: &Arc<Engine>, path: &str, body: &str) -> (u16, serde_json::Value) {
        answered(route(
            engine,
            Method::Post,
            path,
            None,
            body.as_bytes().to_vec(),
        ))
    }

    fn fixture(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../fixtures")
            .join(name)
    }

    fn wait_for_job(engine: &Arc<Engine>) -> serde_json::Value {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            let status = call(engine, "/api/progress", None, Vec::new());
            if status["done"] == true {
                return status;
            }
            assert!(std::time::Instant::now() < deadline, "job never finished");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    #[test]
    fn an_unknown_route_is_a_404_with_a_not_found_body() {
        let engine = Arc::new(Engine::new());
        let result = route(&engine, Method::Get, "/api/nope", None, Vec::new());
        assert_eq!(
            answered(result),
            (
                404,
                serde_json::json!({ "kind": "not_found", "message": "no route for /api/nope" })
            )
        );
    }

    #[test]
    fn a_malformed_request_body_is_a_400_with_an_invalid_body() {
        let engine = Arc::new(Engine::new());
        let (status, body) = post(&engine, "/api/query", "not json");
        assert_eq!(status, 400);
        assert_eq!(body["kind"], "invalid");
        assert!(!body["message"].as_str().unwrap().is_empty());
    }

    #[test]
    fn asking_for_data_with_no_log_open_is_a_404() {
        let engine = Arc::new(Engine::new());
        let query = r#"{"t0Us":0,"t1Us":10,"signals":[],"maxPoints":10}"#;
        assert_eq!(
            post(&engine, "/api/query", query),
            (
                404,
                serde_json::json!({ "kind": "not_found", "message": "no log is open" })
            )
        );
    }

    #[test]
    fn every_error_kind_has_one_http_status() {
        let statuses: Vec<(ErrorKind, u16)> = [
            ErrorKind::NotFound,
            ErrorKind::Invalid,
            ErrorKind::Parse,
            ErrorKind::Binary,
            ErrorKind::Cancelled,
            ErrorKind::Io,
            ErrorKind::Internal,
        ]
        .into_iter()
        .map(|kind| (kind, status_for(kind)))
        .collect();
        assert_eq!(
            statuses,
            [
                (ErrorKind::NotFound, 404),
                (ErrorKind::Invalid, 400),
                (ErrorKind::Parse, 400),
                (ErrorKind::Binary, 400),
                (ErrorKind::Cancelled, 409),
                (ErrorKind::Io, 500),
                (ErrorKind::Internal, 500),
            ]
        );
    }

    #[test]
    fn a_cancelled_job_reports_the_cancelled_kind_in_its_progress() {
        let engine = Arc::new(Engine::new());
        let body = serde_json::json!({ "path": fixture("hypercar_lap.slog") }).to_string();
        // Hold the session lock so the job cannot start scanning before the cancel lands.
        engine
            .with_session(|_| {
                let reply = call(&engine, "/api/begin-open", None, body.into_bytes());
                assert_eq!(reply, serde_json::json!({ "started": true }));
                let (status, reply) = post(&engine, "/api/cancel", "");
                assert_eq!(status, 200);
                assert_eq!(reply["running"], true);
                Ok(())
            })
            .unwrap();
        let status = wait_for_job(&engine);
        assert_eq!(status["error"], "indexing cancelled");
        assert_eq!(status["errorKind"], "cancelled");
    }

    #[test]
    fn a_project_open_reports_whether_its_compare_log_opened() {
        let project = |compare: Option<&str>| {
            let project = serde_json::json!({
                "format": "signal-loom",
                "version": 1,
                "logPath": fixture("cluster_drive.slog"),
                "comparePath": compare.map(fixture),
                "view": { "playheadUs": 0, "spanUs": 1_000_000, "plotted": [] },
            });
            serde_json::json!({ "json": project.to_string() }).to_string()
        };
        let engine = Arc::new(Engine::new());
        let opened = |compare: Option<&str>| {
            let reply = call(
                &engine,
                "/api/begin-project-json",
                None,
                project(compare).into_bytes(),
            );
            assert_eq!(reply, serde_json::json!({ "started": true }));
            wait_for_job(&engine)["project"].clone()
        };

        assert_eq!(opened(None)["compareOpened"], false);
        let with_compare = opened(Some("cluster_drive.slog"));
        assert_eq!(with_compare["compareOpened"], true);
        assert_eq!(with_compare["warnings"], serde_json::json!([]));
        let missing = opened(Some("no_such_compare.slog"));
        assert_eq!(missing["compareOpened"], false);
        assert_eq!(missing["warnings"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn cli_parses_help_version_startup_log_dbc_and_rejects_conflicts() {
        assert!(matches!(
            parse_cli(["--help".to_string()]).unwrap(),
            CliOutcome::Print(text) if text.contains("usage:")
        ));
        assert!(matches!(
            parse_cli(["--version".to_string()]).unwrap(),
            CliOutcome::Print(text) if text == VERSION
        ));
        let CliOutcome::Run(cfg) = parse_cli(
            [
                "--port",
                "49000",
                "--log",
                "drive.blf",
                "--dbc",
                "pt.dbc@1",
                "--dbc",
                "body.dbc@2",
            ]
            .into_iter()
            .map(str::to_string),
        )
        .unwrap() else {
            panic!("expected Run");
        };
        assert_eq!(cfg.port, 49000);
        assert_eq!(cfg.log, Some(PathBuf::from("drive.blf")));
        assert_eq!(
            cfg.dbcs,
            vec![(PathBuf::from("pt.dbc"), 1), (PathBuf::from("body.dbc"), 2)]
        );

        assert!(parse_cli(["--dbc", "only.dbc"].into_iter().map(str::to_string)).is_err());
        assert!(parse_cli(
            ["--project", "a.loom", "--log", "b.blf"]
                .into_iter()
                .map(str::to_string)
        )
        .is_err());
        assert!(parse_cli(["--bogus".to_string()]).is_err());
    }

    #[test]
    fn startup_log_summary_and_judge_routes_work_without_reindexing() {
        let empty = Arc::new(Engine::new());
        assert_eq!(
            answered(route(&empty, Method::Get, "/api/summary", None, Vec::new())).0,
            404
        );

        let engine = Arc::new(Engine::new());
        start_initial_job(
            &engine,
            ServeConfig {
                port: 43128,
                log: Some(fixture("judge/brake.asc")),
                dbcs: vec![(fixture("judge/brake.dbc"), 0)],
                project: None,
            },
        );
        let status = wait_for_job(&engine);
        assert_eq!(status["error"], serde_json::Value::Null);
        assert_eq!(status["summary"]["logLabel"], "brake.asc");

        // Even after `/api/progress` was consumed, `GET /api/summary` returns the live session
        // with enriched DBC signal metadata (`definedName`, `channel`, `labels`).
        let (code, summary) = answered(route(
            &engine,
            Method::Get,
            "/api/summary",
            None,
            Vec::new(),
        ));
        assert_eq!(code, 200);
        assert_eq!(summary["logLabel"], "brake.asc");
        let lamp = summary["signals"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "BrakeLamp")
            .expect("BrakeLamp signal");
        assert_eq!(lamp["definedName"], "BrakeLamp");
        assert_eq!(lamp["channel"], 0);
        assert!(lamp.get("labels").is_none());

        let req_bytes = std::fs::read(fixture("judge/request.json")).unwrap();
        let expected: serde_json::Value =
            serde_json::from_slice(&std::fs::read(fixture("judge/expected-verdict.json")).unwrap())
                .unwrap();
        let (code, verdict) = answered(route(&engine, Method::Post, "/api/judge", None, req_bytes));
        assert_eq!(code, 200);
        // The in-memory verdict is the CLI's verdict, log hash included.
        assert_eq!(verdict, expected);

        let (bad_code, bad_body) = post(
            &engine,
            "/api/judge",
            r#"{"format":"wrong","spec_id":"bad","cases":[]}"#,
        );
        assert_eq!(bad_code, 400);
        assert_eq!(bad_body["kind"], "invalid");
    }
}
