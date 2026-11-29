use std::{fs, io, path::Path};

use anyhow::Result;
use axum::{
    extract::{Path as AxumPath, Request, State},
    http::StatusCode,
    response::{Redirect, Response},
    Extension,
};

use crate::{
    db::get_track_source,
    derived::{serve_stream_file, StreamDigests, StreamFile},
    error::AppError,
    files::is_hash_id,
    models::Track,
    state::AppState,
};

mod cache;
use cache::{
    current_generation_name, ensure_hls_cache, hls_cache_dir, is_generation, INVALID_GENERATION,
};

const HLS_VERSION: &str = "v2";

pub(crate) fn verified_hls_url(id: &str, file: &str) -> String {
    format!("/api/v1/tracks/{id}/hls/{HLS_VERSION}/{file}")
}

pub fn track_hls_url(track: &Track) -> String {
    verified_hls_url(&track.id, "index.m3u8")
}

pub(crate) async fn redirect_legacy_hls(
    AxumPath(id): AxumPath<String>,
) -> Result<Redirect, AppError> {
    if !is_hash_id(&id) {
        return Err(AppError::not_found("Track not found"));
    }
    Ok(Redirect::temporary(&verified_hls_url(&id, "index.m3u8")))
}

pub async fn get_hls_playlist(
    State(state): State<AppState>,
    Extension(digests): Extension<StreamDigests>,
    AxumPath(id): AxumPath<String>,
    request: Request,
) -> Result<Response, AppError> {
    let _guard = state.mutation_lock(format!("track:{id}")).await;
    let source = get_track_source(&state, &id)
        .await?
        .ok_or_else(|| AppError::not_found("Track not found"))?;
    let dir = ensure_hls_cache(&state, &id, source, digests.clone()).await?;
    let playlist = dir.join("index.m3u8");
    serve_stream_file(
        request,
        "application/vnd.apple.mpegurl",
        "private, no-cache",
        move || digests.open(&playlist, None),
    )
    .await
}

pub(crate) async fn get_hls_segment(
    State(state): State<AppState>,
    Extension(digests): Extension<StreamDigests>,
    AxumPath((id, generation, segment)): AxumPath<(String, String, String)>,
    request: Request,
) -> Result<Response, AppError> {
    if !is_generation(&generation) {
        return Err(AppError::not_found("HLS generation not found"));
    }
    let (size, hash, _) =
        pinned_media(&segment).ok_or_else(|| AppError::not_found("HLS segment not found"))?;
    let hash = hash.to_owned();
    let source = get_track_source(&state, &id)
        .await?
        .ok_or_else(|| AppError::not_found("Track not found"))?;
    let root = hls_cache_dir(&state, &id);
    serve_stream_file(
        request,
        "audio/mp4",
        "private, max-age=31536000, immutable",
        move || {
            digests.verify_source(&source, &id)?;
            let error =
                match open_hls_media(&digests, &root.join(&generation), &segment, size, &hash) {
                    Err(error) if error.status == StatusCode::NOT_FOUND => error,
                    result => return result,
                };
            let mut observed_generation = current_generation_name(&root)?;
            loop {
                let entries = match fs::read_dir(&root) {
                    Err(missing) if missing.kind() == io::ErrorKind::NotFound => return Err(error),
                    entries => entries?,
                };
                for entry in entries {
                    let entry = entry?;
                    let path = entry.path();
                    if entry
                        .file_name()
                        .to_str()
                        .is_some_and(|name| name != generation && is_generation(name))
                        && path.is_dir()
                    {
                        match open_hls_media(&digests, &path, &segment, size, &hash) {
                            Err(error) if error.status == StatusCode::NOT_FOUND => continue,
                            result => return result,
                        }
                    }
                }
                let current = current_generation_name(&root)?;
                if current == observed_generation {
                    return Err(error);
                }
                observed_generation = current;
            }
        },
    )
    .await
}

fn open_hls_media(
    digests: &StreamDigests,
    dir: &Path,
    segment: &str,
    size: u64,
    hash: &str,
) -> Result<StreamFile, AppError> {
    let stream = digests.open(&dir.join(segment), Some(size))?;
    if stream.hash != hash {
        if let Err(error) = fs::File::create(dir.join(INVALID_GENERATION))
            && error.kind() != io::ErrorKind::NotFound
        {
            return Err(anyhow::Error::new(error)
                .context("Cannot mark damaged HLS generation")
                .into());
        }
        return Err(AppError::not_found("HLS segment not found"));
    }
    Ok(stream)
}

fn pinned_media(uri: &str) -> Option<(u64, &str, &str)> {
    let (size, media) = uri.split_once('-')?;
    let (hash, file) = media.split_once('-')?;
    let size = size.parse::<u64>().ok()?;
    (size != 0 && is_hash_id(hash) && (file == "init.mp4" || is_hls_segment(file)))
        .then_some((size, hash, file))
}

fn is_hls_segment(value: &str) -> bool {
    let Some(number) = value
        .strip_prefix("segment-")
        .and_then(|value| value.strip_suffix(".m4s"))
    else {
        return false;
    };
    !number.is_empty() && number.len() <= 16 && number.bytes().all(|byte| byte.is_ascii_digit())
}

#[cfg(all(test, unix))]
mod tests;
