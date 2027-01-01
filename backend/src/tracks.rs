use std::io;

use axum::{
    Json,
    extract::{Path as AxumPath, Query, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::fs;
use tower::ServiceExt;
use tower_http::services::ServeFile;

use crate::{
    categories::category_display_name,
    db::{self, TrackSource, delete_track_row, get_track_source},
    derived::{delete_track_derived_files, etag_condition_matches},
    error::AppError,
    events::broadcast,
    files::{AudioSourceChanged, audio_content_matches, is_hash_id, verify_audio_source},
    media::{CutPreview, preview_cut, read_cut_source, validate_cut},
    models::{AudioCut, TrackDto},
    scanner::can_write_music,
    state::AppState,
};

mod failed;
mod update;
mod update_plan;
pub use failed::{get_errored_tracks, requeue_track};
pub(crate) use update::publish_track_edit;
pub use update::update_track;

#[derive(Deserialize)]
pub struct TracksQuery {
    category: Option<String>,
}

pub async fn get_tracks(
    State(state): State<AppState>,
    Query(query): Query<TracksQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let category = query
        .category
        .as_deref()
        .filter(|category| category_display_name(category).is_some());
    let json = |tracks: Vec<_>| Json(tracks.into_iter().map(TrackDto::from).collect::<Vec<_>>());
    if let Some(category) = category {
        return Ok(json(db::list_tracks_by_category(&state, category).await?).into_response());
    }
    let (revision, tracks) = db::library_snapshot(&state, move |revision| {
        etag_condition_matches(
            &headers,
            header::IF_NONE_MATCH,
            &format!("\"{revision}\""),
            true,
        )
    })
    .await?;
    let response = match tracks {
        Some(tracks) => json(tracks).into_response(),
        None => StatusCode::NOT_MODIFIED.into_response(),
    };
    Ok((
        [
            (header::ETAG, format!("W/\"{revision}\"")),
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        response,
    )
        .into_response())
}

pub async fn get_cover_small(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    request: Request,
) -> Result<Response, AppError> {
    cover_response(state, &id, "small", request).await
}

pub async fn get_cover_original(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    request: Request,
) -> Result<Response, AppError> {
    cover_response(state, &id, "original", request).await
}

async fn cover_response(
    state: AppState,
    id: &str,
    size: &str,
    request: Request,
) -> Result<Response, AppError> {
    if !is_hash_id(id) {
        return Err(AppError::not_found("Cover not found"));
    }
    let cover_path = state.covers_dir.join(format!("{id}_{size}.webp"));
    if !fs::metadata(&cover_path)
        .await
        .is_ok_and(|meta| meta.is_file())
    {
        return Err(AppError::not_found("Cover not found"));
    }
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/webp"));
    let Ok(response) = ServeFile::new(cover_path).oneshot(request).await;
    Ok((headers, response).into_response())
}

pub async fn get_cut_info(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Value>, AppError> {
    let (_guard, track) = locked_cut_source(&state, &id).await?;
    let source = read_cut_source(&track.path).await?;
    Ok(Json(json!({"duration_seconds": source.duration})))
}

#[derive(Deserialize)]
pub struct CutPreviewRequest {
    remove_section: AudioCut,
    #[serde(default)]
    selection_only: bool,
}

pub async fn get_cut_preview(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(request): Json<CutPreviewRequest>,
) -> Result<Response, AppError> {
    let (_guard, track) = locked_cut_source(&state, &id).await?;
    let path = &track.path;
    let source = read_cut_source(path).await?;
    validate_cut(request.remove_section, source.duration)
        .map_err(|error| AppError::bad_request(&error.to_string()))?;
    let audio = preview_cut(
        path,
        request.remove_section,
        source.duration,
        if request.selection_only {
            CutPreview::Selection
        } else {
            CutPreview::Join
        },
    )
    .await?;
    Ok((
        [
            (header::CONTENT_TYPE, "audio/wav"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        audio,
    )
        .into_response())
}

async fn locked_cut_source(
    state: &AppState,
    id: &str,
) -> Result<(tokio::sync::OwnedMutexGuard<()>, TrackSource), AppError> {
    let missing = || AppError::not_found("Track not found");
    get_track_source(state, id).await?.ok_or_else(missing)?;
    let guard = state.mutation_lock(format!("track:{id}")).await;
    let track = get_track_source(state, id).await?.ok_or_else(missing)?;
    let id = id.to_owned();
    let track = tokio::task::spawn_blocking(move || -> Result<_, AppError> {
        verify_track_source(&track, &id, &std::fs::metadata(&track.path)?)?;
        Ok(track)
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok((guard, track))
}

fn verify_track_source(
    track: &TrackSource,
    id: &str,
    metadata: &std::fs::Metadata,
) -> Result<(), AppError> {
    verify_audio_source(metadata, track.inode, track.file_signature.as_deref())?;
    if track.file_signature.is_some() && !audio_content_matches(&track.path, id)? {
        return Err(AudioSourceChanged.into());
    }
    Ok(())
}

pub async fn delete_track(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<StatusCode, AppError> {
    let _guard = state.mutation_lock(format!("track:{id}")).await;
    if !can_write_music(&state).await {
        return Err(AppError::forbidden(
            "Music directory is read-only or unavailable",
        ));
    }
    let track = get_track_source(&state, &id)
        .await?
        .ok_or_else(|| AppError::not_found("Track not found; refresh and try again"))?;
    let source_id = id.clone();
    tokio::task::spawn_blocking(move || -> Result<(), AppError> {
        let metadata = match std::fs::metadata(&track.path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        verify_track_source(&track, &source_id, &metadata)?;
        match std::fs::remove_file(track.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    })
    .await
    .map_err(anyhow::Error::from)??;
    delete_track_row(&state, &id).await?;
    delete_track_derived_files(&state, &id).await;
    tracing::info!(track_id = id, "track deleted");
    broadcast(
        &state,
        "track_deleted",
        Some("Deleted track"),
        Some("info"),
        Some(json!({"id": id})),
    );
    Ok(StatusCode::ACCEPTED)
}
