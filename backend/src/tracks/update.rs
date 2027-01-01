use std::path::Path;

use axum::{
    Json,
    extract::{Path as AxumPath, State},
};
use serde_json::{Value, json};

use crate::{
    artwork::download_artwork_as_jpeg,
    db::{self, get_track, save_track},
    derived::delete_track_derived_files,
    error::AppError,
    events::broadcast,
    files::{file_signature, inode},
    media::{AudioUpdate, extract_cover, prepare_audio_update, read_cut_source, validate_cut},
    models::{Track, TrackDto, TrackUpdate},
    scanner::can_write_music,
    state::AppState,
    time::{now, system_time_secs},
};

use super::update_plan::UpdatePlan;

pub async fn update_track(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(update): Json<TrackUpdate>,
) -> Result<Json<Value>, AppError> {
    if !can_write_music(&state).await {
        return Err(AppError::forbidden(
            "Music directory is read-only or unavailable",
        ));
    }
    let track = get_track(&state, &id)
        .await?
        .ok_or_else(|| AppError::not_found("Track not found"))?;
    if let Some(cut) = update.remove_section {
        let source = read_cut_source(Path::new(&track.file_path)).await?;
        validate_cut(cut, source.duration)
            .map_err(|error| AppError::bad_request(&error.to_string()))?;
    }
    let plan = UpdatePlan::new(&state, &track, &update).await?;
    if !plan.changes_audio(&update) && !plan.tags_changed {
        return Ok(Json(json!({"status": "no_changes"})));
    }
    let rename_file = plan.rename_file;

    state.jobs.clone().spawn(async move {
        match apply_track_update(&state, &id, update).await {
            Ok(dto) => {
                tracing::info!(track_id = dto.id, rename_file, "track updated");
                broadcast(
                    &state,
                    "track_updated",
                    Some("Track updated"),
                    Some("success"),
                    Some({
                        let mut payload = json!(dto);
                        payload["previous_id"] = json!(id);
                        payload
                    }),
                );
            }
            Err(error) => {
                let message = error.message;
                tracing::error!(
                    track_id = id.as_str(),
                    error = message.as_str(),
                    "track update failed"
                );
                broadcast(
                    &state,
                    "track_update_failed",
                    Some("Failed to update track"),
                    Some("error"),
                    Some(json!({"id": id, "error": message})),
                );
            }
        }
    });

    Ok(Json(json!({"status": "queued"})))
}

async fn apply_track_update(
    state: &AppState,
    id: &str,
    update: TrackUpdate,
) -> Result<TrackDto, AppError> {
    let _guard = state.mutation_lock(format!("track:{id}")).await;
    let mut track = get_track(state, id)
        .await?
        .ok_or_else(|| AppError::not_found("Track not found"))?;
    let plan = UpdatePlan::new(state, &track, &update).await?;
    let only_tags_changed = !plan.changes_audio(&update) && plan.tags_changed;
    let UpdatePlan {
        title: new_title,
        artist: new_artist,
        path: new_path,
        tags: new_tags,
        metadata_changed,
        finalize_tags,
        rename_file,
        ..
    } = plan;
    let artwork_url = update.artwork_url.filter(|url| !url.trim().is_empty());
    if only_tags_changed {
        track.tags = db::set_track_tags(state, &track.id, &new_tags, finalize_tags).await?;
        return Ok(track.into());
    }

    let jpeg_path = if let Some(artwork_url) = artwork_url {
        Some(download_artwork_as_jpeg(&artwork_url, &state.data_dir.join(".cache")).await?)
    } else {
        None
    };

    let target_path =
        (rename_file && new_path != Path::new(&track.file_path)).then_some(new_path.as_path());
    let updated = publish_track_edit(
        state,
        track,
        AudioUpdate {
            title: metadata_changed.then_some(new_title.as_str()),
            artist: metadata_changed.then_some(new_artist.as_str()),
            cover_jpeg_path: jpeg_path.as_deref(),
            target_path,
            standardize_tags: false,
            update_mtime: true,
            remove_section: update.remove_section,
        },
        Some((&new_tags, finalize_tags)),
    )
    .await?;
    updated
        .map(Into::into)
        .ok_or_else(|| AppError::conflict("This edit would duplicate another track"))
}

pub(crate) async fn publish_track_edit(
    state: &AppState,
    mut track: Track,
    update: AudioUpdate<'_>,
    tag_changes: Option<(&[String], bool)>,
) -> anyhow::Result<Option<Track>> {
    if let Some(title) = update.title {
        title.clone_into(&mut track.title);
    }
    if let Some(artist) = update.artist {
        artist.clone_into(&mut track.artist);
    }
    let cache_dir = state.data_dir.join(".cache");
    let renamed = update
        .target_path
        .is_some_and(|path| path != Path::new(&track.file_path));
    let prepared = prepare_audio_update(Path::new(&track.file_path), &cache_dir, update).await?;
    let old_id = track.id.clone();
    let publication = if let Some(hash) = prepared.staged_hash().await? {
        let guard = state.publication_lock(&hash).await;
        if hash != old_id && db::get_track_source(state, &hash).await?.is_some() {
            return Ok(None);
        }
        track.id = hash;
        Some(guard)
    } else {
        None
    };
    let content_changed = publication.is_some();
    if !content_changed && !renamed {
        prepared
            .publish(track.inode, track.file_signature.as_deref())
            .await?;
        track.tags = save_track(state, &old_id, &track, tag_changes).await?;
        return Ok(Some(track));
    }
    if let Some(duration) = prepared.cut_duration {
        track.duration = duration;
    }
    let published = prepared
        .publish_for_edit(
            track.inode,
            track.file_signature.as_deref(),
            track.file_signature.as_ref().map(|_| old_id.as_str()),
            (content_changed || track.file_signature.is_some()).then_some(track.id.as_str()),
            #[cfg(windows)]
            None,
        )
        .await?;
    track.file_path = published.path.to_string_lossy().into_owned();
    track.updated_at = published
        .metadata
        .modified()
        .ok()
        .and_then(system_time_secs)
        .unwrap_or_else(now);
    track.inode = inode(&published.metadata);
    track.file_signature = Some(file_signature(&published.metadata));
    if content_changed {
        let cover = extract_cover(&published.path, &state.covers_dir, &track.id)
            .await
            .unwrap_or_default();
        track.has_cover = cover.is_some();
        track.cover_thumbhash = cover.and_then(|cover| cover.thumbhash);
    }
    match save_track(state, &old_id, &track, tag_changes).await {
        Ok(tags) => {
            published.commit();
            track.tags = tags;
        }
        Err(error) => {
            let (error, restored) =
                tokio::task::spawn_blocking(move || published.rollback(error)).await?;
            if old_id != track.id {
                delete_track_derived_files(state, &track.id).await;
            }
            if let Some(metadata) = restored
                && let Err(refresh) = db::save_track_fingerprint(
                    state,
                    &old_id,
                    inode(&metadata),
                    &file_signature(&metadata),
                )
                .await
            {
                let message = format!(
                    "{error}. Restored audio but could not refresh its fingerprint: {refresh}"
                );
                return Err(error.context(message));
            }
            return Err(error);
        }
    }
    if old_id != track.id {
        delete_track_derived_files(state, &old_id).await;
    }
    Ok(Some(track))
}
