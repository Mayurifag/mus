use std::{
    fs::{self, File},
    io,
    path::Path,
    process::Stdio,
    time::Duration,
};

use anyhow::Context;
use axum::{
    body::Body,
    extract::Request,
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt},
    process::Command,
};
use tokio_util::io::ReaderStream;

use crate::{
    db::TrackSource, error::AppError, files::file_signature, process::run_command_status,
    state::AppState,
};

mod digests;
pub(crate) use digests::StreamDigests;

pub(crate) struct VerifiedStreamSource {
    file: File,
    signature: String,
}

pub(crate) struct StreamFile {
    file: File,
    size: u64,
    pub(crate) hash: String,
}

pub(crate) async fn serve_stream_file(
    request: Request,
    content_type: &'static str,
    cache_control: &'static str,
    open: impl FnOnce() -> Result<StreamFile, AppError> + Send + 'static,
) -> Result<Response, AppError> {
    let StreamFile { file, size, hash } = tokio::task::spawn_blocking(open)
        .await
        .context("Audio cache read failed")??;
    let validator = format!("\"{hash}\"");
    let headers = request.headers();
    if headers.contains_key(header::IF_MATCH)
        && !etag_condition_matches(headers, header::IF_MATCH, &validator, false)
    {
        return Ok(StatusCode::PRECONDITION_FAILED.into_response());
    }
    let response = Response::builder()
        .header(header::CACHE_CONTROL, cache_control)
        .header(header::ETAG, &validator);
    if etag_condition_matches(headers, header::IF_NONE_MATCH, &validator, true) {
        return Ok(response
            .status(StatusCode::NOT_MODIFIED)
            .body(Body::empty())
            .context("Stream response failed")?);
    }

    let mut response = response.header(header::ACCEPT_RANGES, "bytes");
    let mut start = 0;
    let mut length = size;
    if request.method() == Method::GET
        && let Some((unit, range)) = headers
            .get(header::RANGE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split_once('='))
        && unit.eq_ignore_ascii_case("bytes")
        && !range.contains(',')
        && headers
            .get(header::IF_RANGE)
            .is_none_or(|tag| tag == validator.as_str())
    {
        let Some((first, last)) = single_byte_range(range, size) else {
            return Ok(response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .context("Stream range response failed")?);
        };
        start = first;
        length = last - first + 1;
        response = response.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!("bytes {first}-{last}/{size}"),
        );
    }
    let body = if request.method() == Method::HEAD {
        Body::empty()
    } else {
        let mut file = tokio::fs::File::from_std(file);
        if start > 0 {
            file.seek(io::SeekFrom::Start(start)).await?;
        }
        Body::from_stream(ReaderStream::with_capacity(file.take(length), 64 * 1024))
    };
    Ok(response
        .header(header::CONTENT_TYPE, HeaderValue::from_static(content_type))
        .header(header::CONTENT_LENGTH, length)
        .body(body)
        .context("Stream response failed")?)
}

fn etag_condition_matches(
    headers: &axum::http::HeaderMap,
    name: header::HeaderName,
    validator: &str,
    weak: bool,
) -> bool {
    headers.get_all(name).iter().any(|value| {
        value.to_str().is_ok_and(|value| {
            value.split(',').any(|candidate| {
                let candidate = candidate.trim();
                candidate == "*"
                    || candidate == validator
                    || weak && candidate.strip_prefix("W/") == Some(validator)
            })
        })
    })
}

fn single_byte_range(range: &str, size: u64) -> Option<(u64, u64)> {
    let decimal = |value: &str| {
        (!value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| value.parse::<u64>().unwrap_or(u64::MAX))
    };
    let last = size.checked_sub(1)?;
    let (start, end) = range.trim().split_once('-')?;
    if start.is_empty() {
        let suffix = decimal(end)?;
        return (suffix > 0).then(|| (size.saturating_sub(suffix), last));
    }
    let start = decimal(start)?;
    let end = if end.is_empty() {
        last
    } else {
        decimal(end)?.min(last)
    };
    (start <= end).then_some((start, end))
}

impl VerifiedStreamSource {
    pub(crate) async fn open(
        source: TrackSource,
        id: String,
        digests: StreamDigests,
    ) -> Result<Self, AppError> {
        tokio::task::spawn_blocking(move || {
            let file = digests.open_source_for_encoding(&source, &id)?;
            let metadata = file.metadata()?;
            Ok(Self {
                file,
                signature: file_signature(&metadata),
            })
        })
        .await
        .context("Audio source verification failed")?
    }

    pub(crate) fn ffmpeg(&self) -> io::Result<Command> {
        let mut command = Command::new("ffmpeg");
        command
            .args([
                "-y",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                "fd:",
            ])
            .stdin(self.file.try_clone()?)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        Ok(command)
    }

    pub(crate) async fn encode(
        self,
        state: &AppState,
        command: Command,
        format: &'static str,
    ) -> Result<(), AppError> {
        state
            .shutdown
            .run_until_cancelled(run_command_status(command, Duration::from_hours(6)))
            .await
            .with_context(|| format!("{format} generation interrupted by shutdown"))?
            .and_then(|status| {
                anyhow::ensure!(status.success(), "ffmpeg exited with {status}");
                Ok(())
            })
            .with_context(|| format!("Cannot encode {format} audio"))?;
        let metadata = tokio::fs::File::from_std(self.file).metadata().await?;
        if file_signature(&metadata) != self.signature {
            return Err(AppError::conflict("Audio file changed"));
        }
        Ok(())
    }
}

pub async fn delete_track_derived_files(state: &AppState, id: &str) {
    let hls = state.data_dir.join(".cache").join("hls").join(id);
    let opus = crate::opus::opus_cache_dir(state, id);
    let small = state.covers_dir.join(format!("{id}_small.webp"));
    let original = state.covers_dir.join(format!("{id}_original.webp"));
    let track_id = id.to_owned();
    if let Err(error) = tokio::task::spawn_blocking(move || {
        for dir in [hls, opus] {
            if let Err(error) = fs::remove_dir_all(&dir)
                && error.kind() != io::ErrorKind::NotFound
            {
                tracing::warn!(track_id, path = %dir.display(), error = %error, "failed to delete audio cache");
            }
        }
        remove_file(&small);
        remove_file(&original);
    })
    .await
    {
        tracing::warn!(track_id = id, error = %error, "derived file cleanup worker failed");
    }
}

fn remove_file(path: &Path) {
    if let Err(error) = fs::remove_file(path)
        && error.kind() != io::ErrorKind::NotFound
    {
        tracing::warn!(path = %path.display(), error = %error, "failed to delete derived file");
    }
}
