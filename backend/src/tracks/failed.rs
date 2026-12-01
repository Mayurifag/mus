use std::path::Path;

use axum::{
    Json,
    extract::{Path as AxumPath, State},
};
use serde_json::{Value, json};

use crate::{
    db::{errored_tracks, get_track},
    error::AppError,
    models::TrackDto,
    scanner::upsert_path,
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
    let track = get_track(&state, &id)
        .await?
        .ok_or_else(|| AppError::not_found("Track not found"))?;
    upsert_path(&state, Path::new(&track.file_path), None, None).await?;
    Ok(Json(
        json!({"message": format!("Track '{}' re-queued for processing", track.title)}),
    ))
}
