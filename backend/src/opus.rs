use std::path::{Path, PathBuf};

use anyhow::Context;
use axum::{
    Extension,
    extract::{Path as AxumPath, Request, State},
    response::Response,
};
use tokio::fs;

use crate::{
    db::get_track_source,
    derived::{StreamDigests, VerifiedStreamSource, serve_stream_file},
    error::AppError,
    state::AppState,
};

const OPUS_FILENAME: &str = "opus-96k-v1.opus";

pub(crate) fn track_opus_url(id: &str) -> String {
    format!("/api/v1/tracks/{id}/{OPUS_FILENAME}")
}

pub(crate) fn opus_cache_dir(state: &AppState, id: &str) -> PathBuf {
    state.data_dir.join(".cache/opus").join(id)
}

pub(crate) async fn get_opus(
    State(state): State<AppState>,
    Extension(digests): Extension<StreamDigests>,
    AxumPath(id): AxumPath<String>,
    request: Request,
) -> Result<Response, AppError> {
    let _guard = state.mutation_lock(format!("track:{id}")).await;
    let source = get_track_source(&state, &id)
        .await?
        .ok_or_else(|| AppError::not_found("Track not found"))?;
    let dir = opus_cache_dir(&state, &id);
    let path = dir.join(OPUS_FILENAME);
    if !fs::metadata(&path)
        .await
        .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
    {
        let verified =
            VerifiedStreamSource::open(source.clone(), id.clone(), digests.clone()).await?;
        encode_opus(&state, verified, dir, &path).await?;
    }

    serve_stream_file(request, move || {
        digests.verify_source(&source, &id)?;
        digests.open(&path)
    })
    .await
}

async fn encode_opus(
    state: &AppState,
    source: VerifiedStreamSource,
    dir: PathBuf,
    path: &Path,
) -> Result<(), AppError> {
    fs::create_dir_all(&dir).await?;
    let temp = tokio::task::spawn_blocking(move || tempfile::NamedTempFile::new_in(dir))
        .await
        .context("Opus staging failed")??;
    let temp = temp.into_temp_path();
    let mut command = source.ffmpeg()?;
    command
        .args([
            "-map",
            "0:a:0",
            "-map_metadata",
            "-1",
            "-c:a",
            "libopus",
            "-b:a",
            "96k",
            "-vbr",
            "on",
            "-ac",
            "2",
            "-fflags",
            "+bitexact",
            "-f",
            "opus",
        ])
        .arg(&temp);

    source.encode(state, command).await?;
    fs::rename(&temp, path).await?;
    Ok(())
}
