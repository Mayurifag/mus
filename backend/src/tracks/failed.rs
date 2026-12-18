use std::path::Path;

use axum::{
    Json,
    extract::{Path as AxumPath, State},
};
use serde_json::{Value, json};

use crate::{
    db::{ScanTrack, errored_tracks, get_track},
    error::AppError,
    models::TrackDto,
    scanner::{broadcast_track_update, music_root_ready, upsert_path},
    state::AppState,
};

pub async fn get_errored_tracks(
    State(state): State<AppState>,
) -> Result<Json<Vec<TrackDto>>, AppError> {
    let tracks = errored_tracks(&state).await?;
    Ok(Json(tracks.into_iter().map(TrackDto::from).collect()))
}

pub async fn requeue_track(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Value>, AppError> {
    let _scan = state.mutation_lock("scanner".into()).await;
    let track = get_track(&state, &id)
        .await?
        .map(ScanTrack::from)
        .ok_or_else(|| AppError::not_found("Track not found"))?;
    if !music_root_ready(&state).await.unwrap_or(false) {
        return Err(AppError::forbidden("Music directory is unavailable"));
    }
    let path = Path::new(&track.file_path);
    let (updated, registered) = upsert_path(&state, path, None, None, Some(&track)).await?;
    if registered.is_some() {
        broadcast_track_update(&state, updated, &id);
    }
    Ok(Json(
        json!({"message": format!("Track '{}' re-queued for processing", track.title)}),
    ))
}
