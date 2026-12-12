use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    /// Message timeout in cycle times.
    pub timeout_factor: f64,
    /// How many of the map's messages appear in the log. `None` without a
    /// map, or for a log without CAN frames.
    pub map_match: Option<MapMatch>,
    pub log_label: String,
    pub log_path: Option<String>,
    pub map_label: Option<String>,
    pub map_path: Option<String>,
    /// Decoder files in installation order, including per-channel additions.
    pub map_files: Vec<(String, u8)>,
    pub format: String,
    pub frame_count: u64,
    pub event_count: u64,
    pub events_truncated: bool,
    pub checkpoint_count: u64,
    pub t_start_us: u64,
    pub t_end_us: u64,
    pub bytes: u64,
    pub signals: Vec<SignalDto>,
    pub events: Vec<EventDto>,
    /// Fault bursts for the whole log, including ones past the event-list cap.
    pub faults: Vec<FaultDto>,
    pub skipped_records: u64,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapMatch {
    pub matched: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalLabelDto {
    pub value: i64,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalDto {
    pub name: String,
    /// DBC `SG_` name before disambiguation (`Name@<id>` / `Name@<ch>`). Set
    /// whenever the signal comes from a map or DBC so `loom-judge/1` pairs can
    /// be constructed directly from `/api/summary`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub defined_name: Option<String>,
    pub unit: String,
    pub message_name: String,
    pub message_id: Option<u32>,
    /// CAN channel (`0` = applies on every channel).
    pub channel: u8,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
    pub from_map: bool,
    /// `VAL_` enum labels, sorted by raw value, omitted when empty.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<SignalLabelDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDto {
    pub t_us: u64,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaultDto {
    pub t_us: u64,
    pub label: String,
    pub count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesDto {
    pub name: String,
    pub unit: String,
    pub points: Vec<PointDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PointDto {
    pub t: u64,
    pub v: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BusLoad {
    pub frames: u64,
    /// Frames per second in the window.
    pub rate: f64,
    /// Share of a 500 kbit/s classic CAN bus. 1.0 is full.
    pub load: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowStats {
    pub count: u64,
    pub min: f64,
    pub max: f64,
    pub avg: f64,
    pub first: f64,
    pub last: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueDto {
    pub name: String,
    pub unit: String,
    pub value: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameDto {
    pub t_us: u64,
    pub ordinal: u64,
    pub message_id: Option<u32>,
    pub message_name: String,
    pub extended: bool,
    pub dlc: u8,
    pub data_hex: String,
    pub values: Vec<ValueDto>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    #[serde(deserialize_with = "deserialize_us")]
    pub t0_us: u64,
    #[serde(deserialize_with = "deserialize_us")]
    pub t1_us: u64,
    pub signals: Vec<String>,
    pub max_points: usize,
    /// When set, each plotted signal is also returned from the compare log.
    #[serde(default)]
    pub include_compare: bool,
}

/// Timestamps are integer microseconds. A scrubber can still send a fractional
/// sample; round it instead of failing the request.
pub fn deserialize_us<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct Visit;
    impl serde::de::Visitor<'_> for Visit {
        type Value = u64;
        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a timestamp in microseconds")
        }
        fn visit_u64<E: serde::de::Error>(self, value: u64) -> Result<u64, E> {
            Ok(value)
        }
        fn visit_i64<E: serde::de::Error>(self, value: i64) -> Result<u64, E> {
            if value < 0 {
                return Err(E::custom("timestamp is negative"));
            }
            Ok(value as u64)
        }
        fn visit_f64<E: serde::de::Error>(self, value: f64) -> Result<u64, E> {
            if !value.is_finite() || value < 0.0 {
                return Err(E::custom("timestamp is not a usable number"));
            }
            Ok(value.round() as u64)
        }
    }
    deserializer.deserialize_any(Visit)
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StepDir {
    Next,
    Prev,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOpen {
    pub project: crate::project::ProjectFile,
    pub summary: Summary,
    pub warnings: Vec<String>,
    /// Whether the project's compare log is open. False when it names none or
    /// could not be opened; the warnings say why.
    pub compare_opened: bool,
}

/// What opening a project adds to the summary: the project as loaded, and the
/// notes about what could not be opened.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedProject {
    pub project: crate::project::ProjectFile,
    pub warnings: Vec<String>,
    pub compare_opened: bool,
}

/// Polled while a log, DBC, project or capture runs on a background thread.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    pub running: bool,
    pub done: bool,
    pub idle: bool,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub frames: u64,
    pub skipped: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<Summary>,
    /// Set when the finished job opened a project.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<OpenedProject>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The kind of `error`, so the UI can tell a cancel from a failure.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<crate::ErrorKind>,
}

impl IndexStatus {
    /// Mark the job finished with `body` as its failure.
    pub(crate) fn fail(&mut self, body: crate::ErrorBody) {
        self.done = true;
        self.error = Some(body.message);
        self.error_kind = Some(body.kind);
    }
}
