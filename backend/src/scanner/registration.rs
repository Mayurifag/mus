use std::{
    collections::{BTreeSet, HashMap, HashSet},
    path::{Path, PathBuf},
};

use anyhow::{Result, ensure};
use tokio::fs;

use super::{FileSnapshot, file_snapshot, file_snapshot_from_metadata, paths::if_present};
use crate::{
    audio_names::{generate_filename, normalize_artists, normalize_text, parse_artists},
    db::{self, ScanTrack, TrackMove},
    derived::delete_track_derived_files,
    files::{
        AudioSourceChanged, audio_content_matches, can_write, file_content_hash, file_signature,
        inode, verify_audio_source,
    },
    media::{AudioUpdate, MediaMetadata, extract_cover, prepare_audio_update, read_metadata},
    models::{Track, TrackDto},
    state::AppState,
    time::{now, system_time_secs},
    tracks::publish_track_edit,
};

// A duplicate returns no registered path, so callers do not alter the existing track.
pub(crate) async fn upsert_path(
    state: &AppState,
    path: &Path,
    title: Option<String>,
    artist: Option<String>,
    previous: Option<&ScanTrack>,
) -> Result<(TrackDto, Option<PathBuf>)> {
    let snapshot = file_snapshot(path).await?;
    let metadata = read_metadata(path).await?;
    upsert_path_with_snapshot(
        state,
        path,
        (title, artist),
        snapshot,
        metadata,
        previous,
        &HashMap::new(),
    )
    .await
    .map(|(track, _, registered_path)| (track, registered_path))
}

pub(super) async fn upsert_path_with_snapshot(
    state: &AppState,
    path: &Path,
    (title_override, artist_override): (Option<String>, Option<String>),
    snapshot: FileSnapshot,
    metadata: MediaMetadata,
    previous: Option<&ScanTrack>,
    inputs: &HashMap<String, usize>,
) -> Result<(TrackDto, bool, Option<PathBuf>)> {
    let existing_id = previous.map(|track| track.id.as_str());
    let windows_move =
        cfg!(windows) && previous.is_some_and(|track| Path::new(&track.file_path) != path);
    let _guard = state
        .mutation_lock(
            existing_id
                .map(|id| format!("track:{id}"))
                .unwrap_or_else(|| format!("path:{}", path.to_string_lossy())),
        )
        .await;
    if let Some(track) = previous {
        ensure!(
            super::still_registered(state, track).await?,
            AudioSourceChanged
        );
        #[cfg(windows)]
        if windows_move {
            ensure!(
                snapshot.same_windows_file(track)
                    && !super::regular_audio_source(&track.file_path).await?,
                AudioSourceChanged
            );
        }
    }
    if let Some(track) = db::get_track(state, &snapshot.content_hash).await?
        && reconcile_duplicate(state, &track, path, &snapshot, previous).await?
    {
        return Ok((track.into(), false, None));
    }
    let can_broadly_rename =
        title_override.is_some() || artist_override.is_some() || metadata.has_artist;
    let title = normalize_text(&title_override.unwrap_or(metadata.title));
    let artist = normalize_artists(&artist_override.unwrap_or(metadata.artist));
    let writable = can_write(&state.music_dir).await;
    let target_path = if !writable {
        None
    } else if can_broadly_rename {
        generated_filename_path(path, &artist, &title)
    } else {
        normalized_artist_filename(path, &artist, &title)
    };
    let target_path = available_target(state, target_path, existing_id).await?;
    let cache_dir = state.data_dir.join(".cache");
    let prepared = prepare_audio_update(
        path,
        &cache_dir,
        AudioUpdate {
            title: None,
            artist: None,
            cover_jpeg_path: None,
            remove_section: None,
            target_path: target_path.as_deref(),
            standardize_tags: writable
                && !windows_move
                && inputs
                    .get(&snapshot.content_hash)
                    .is_none_or(|count| *count == 1),
            update_mtime: true,
        },
    )
    .await?;
    let staged_hash = prepared.staged_hash().await?;
    let output_id = staged_hash.as_deref().unwrap_or(&snapshot.content_hash);
    let guard = state.publication_lock(output_id).await;
    let registered = db::get_track(state, output_id).await?;
    let keep_original = output_id != snapshot.content_hash
        && existing_id != Some(output_id)
        && (inputs.contains_key(output_id)
            || registered
                .as_ref()
                .is_some_and(|track| Path::new(&track.file_path) != path));
    let (_publication, registered) = if keep_original {
        drop(guard);
        let guard = state.publication_lock(&snapshot.content_hash).await;
        (guard, db::get_track(state, &snapshot.content_hash).await?)
    } else {
        (guard, registered)
    };
    let is_new = existing_id.is_none() && registered.is_none();
    if let Some(track) = registered
        && reconcile_duplicate(state, &track, path, &snapshot, previous).await?
    {
        return Ok((track.into(), false, None));
    }
    let published = if keep_original || (staged_hash.is_none() && target_path.is_none()) {
        None
    } else {
        Some(
            prepared
                .publish_for_edit(
                    inode(&snapshot.meta),
                    Some(&snapshot.file_signature),
                    Some(&snapshot.content_hash),
                    Some(output_id),
                    #[cfg(windows)]
                    snapshot.windows_identity.clone(),
                )
                .await?,
        )
    };
    let (path, meta, id) = match &published {
        Some(file) => (file.path.as_path(), &file.metadata, output_id),
        None => (path, &snapshot.meta, snapshot.content_hash.as_str()),
    };
    let file_path = path.to_string_lossy().to_string();
    let updated_at = meta
        .modified()
        .ok()
        .and_then(system_time_secs)
        .unwrap_or_else(now);
    let mut track = Track {
        id: id.to_owned(),
        title,
        artist,
        duration: metadata.duration,
        file_path,
        added_at: updated_at,
        updated_at,
        has_cover: false,
        cover_thumbhash: None,
        inode: inode(meta),
        file_signature: Some(file_signature(meta)),
        processing_status: "COMPLETE".into(),
        last_error: None,
        tags: Vec::new(),
    };
    if metadata.has_video {
        let cover = extract_cover(path, &state.covers_dir, id)
            .await
            .unwrap_or_default();
        track.has_cover = cover.is_some();
        track.cover_thumbhash = cover.and_then(|cover| cover.thumbhash);
    }
    let path = path.to_path_buf();
    let saved = async {
        verify_audio_source(
            &fs::metadata(&path).await?,
            track.inode,
            track.file_signature.as_deref(),
        )?;
        db::upsert_scanned_track(
            state,
            &track,
            existing_id,
            #[cfg(windows)]
            snapshot.windows_identity,
        )
        .await
    }
    .await;
    (track.added_at, track.tags) = match (saved, published) {
        (Ok(saved), file) => {
            if let Some(file) = file {
                file.commit();
            }
            saved
        }
        (Err(error), file) => {
            if is_new && track.has_cover {
                delete_track_derived_files(state, id).await;
            }
            return Err(match file {
                Some(file) => tokio::task::spawn_blocking(move || file.rollback(error).0).await?,
                None => error,
            });
        }
    };
    if let Some(old_id) = existing_id.filter(|old_id| *old_id != id) {
        delete_track_derived_files(state, old_id).await;
    }
    Ok((track.into(), is_new, Some(path)))
}

async fn reconcile_duplicate(
    state: &AppState,
    track: &Track,
    path: &Path,
    snapshot: &FileSnapshot,
    previous: Option<&ScanTrack>,
) -> Result<bool> {
    if previous.is_some_and(|prior| prior.id == track.id)
        || Path::new(&track.file_path) == path
        || !if_present(fs::metadata(&track.file_path).await)?.is_some_and(|meta| meta.is_file())
    {
        return Ok(false);
    }
    let Some(previous) = previous else {
        snapshot.verify(path).await?;
        return Ok(true);
    };
    // Before dropping a registered entry, confirm the other file still has these bytes.
    let original = PathBuf::from(&track.file_path);
    let hash = tokio::task::spawn_blocking(move || file_content_hash(&original)).await??;
    if hash != track.id {
        return Ok(false);
    }
    super::unregister_locked(state, previous, Some((path, snapshot))).await?;
    Ok(true)
}

pub(super) enum Relocation {
    NotMoved,
    Copy,
    Ambiguous(Vec<String>),
    Moved {
        tracks: Vec<Track>,
        displaced: bool,
        replacement: Option<Box<(PathBuf, FileSnapshot)>>,
    },
}

enum MoveEnd {
    Cycle,
    Missing(String),
    Replaced(Box<(PathBuf, FileSnapshot)>),
}

pub(super) async fn relocate_registered_paths(
    state: &AppState,
    current: &mut HashSet<String>,
    path: &Path,
    replaced: Option<&ScanTrack>,
    snapshot: &FileSnapshot,
) -> Result<Relocation> {
    let Some(mut source) = db::get_track(state, &snapshot.content_hash).await? else {
        return Ok(Relocation::NotMoved);
    };
    let destination = path.to_string_lossy();
    if source.file_path == destination {
        return Ok(Relocation::NotMoved);
    }
    if source.processing_status != "COMPLETE" {
        return Ok(Relocation::Ambiguous(vec![
            destination.into_owned(),
            source.file_path,
        ]));
    }

    // Follow the registered paths until the moves form a cycle or reach a
    // vacated path, which may already contain a new file.
    let mut seen = BTreeSet::new();
    let mut moves = Vec::new();
    let mut to = destination.into_owned();
    let mut next_snapshot;
    let mut at_destination = snapshot;
    let end = loop {
        if !seen.insert(source.id.clone()) {
            return Ok(ambiguous_moves(moves));
        }
        let closed = replaced.is_some_and(|track| source.id == track.id);
        let from = source.file_path.clone();
        moves.push(TrackMove {
            id: source.id,
            from: from.clone(),
            to,
            updated_at: at_destination.mtime,
            inode: inode(&at_destination.meta),
            file_signature: at_destination.file_signature.clone(),
            #[cfg(windows)]
            windows_identity: at_destination.windows_identity.clone(),
            #[cfg(windows)]
            keep_filename: false,
        });
        if closed {
            ensure!(Path::new(&from) == path, AudioSourceChanged);
            break MoveEnd::Cycle;
        }

        let path = Path::new(&from);
        let Some(meta) = if_present(fs::metadata(path).await)?.filter(std::fs::Metadata::is_file)
        else {
            // Keep filename normalization for a simple rename of the same file.
            // An exact copy with a new inode only needs its registered path updated.
            if replaced.is_none()
                && moves.len() == 1
                && source.inode.is_some()
                && source.inode == inode(&snapshot.meta)
            {
                return Ok(Relocation::NotMoved);
            }
            #[cfg(windows)]
            if replaced.is_none()
                && let [survivor] = &mut moves[..]
            {
                survivor.keep_filename = true;
            }
            break MoveEnd::Missing(from);
        };
        let signature = file_signature(&meta);
        if cfg!(unix) && source.file_signature.as_deref() == Some(&signature) {
            return Ok(copy_or_ambiguous(moves));
        }
        next_snapshot = match file_snapshot_from_metadata(path, meta, signature).await {
            Err(error) if super::source_disappeared(path, &error).await? => {
                return Ok(ambiguous_moves(moves));
            }
            result => result?,
        };
        if moves
            .last()
            .is_some_and(|change| change.id == next_snapshot.content_hash)
        {
            return Ok(copy_or_ambiguous(moves));
        }
        source = match db::get_track(state, &next_snapshot.content_hash).await? {
            Some(track) if track.processing_status == "COMPLETE" => track,
            Some(_) => return Ok(ambiguous_moves(moves)),
            None => break MoveEnd::Replaced(Box::new((PathBuf::from(from), next_snapshot))),
        };
        to = from;
        at_destination = &next_snapshot;
    };

    current.insert(path.to_string_lossy().into_owned());
    current.extend(moves.iter().map(|change| change.from.clone()));
    let displaced = replaced.filter(|_| !matches!(end, MoveEnd::Cycle));
    if let Some(track) = displaced {
        seen.insert(track.id.clone());
    }
    let mut guards = Vec::with_capacity(seen.len());
    for id in seen {
        guards.push(state.mutation_lock(format!("track:{id}")).await);
    }
    let (moves, replacement) = tokio::task::spawn_blocking(move || -> Result<_> {
        for change in &moves {
            verify_destination(
                Path::new(&change.to),
                change.inode,
                &change.file_signature,
                &change.id,
            )?;
            #[cfg(windows)]
            ensure!(
                crate::files::windows_file_identity(Path::new(&change.to))
                    == change.windows_identity,
                AudioSourceChanged
            );
        }
        let replacement = match end {
            MoveEnd::Missing(path) => {
                ensure!(
                    !if_present(std::fs::metadata(path))?.is_some_and(|meta| meta.is_file()),
                    AudioSourceChanged
                );
                None
            }
            MoveEnd::Replaced(replacement) => {
                verify_destination(
                    &replacement.0,
                    inode(&replacement.1.meta),
                    &replacement.1.file_signature,
                    &replacement.1.content_hash,
                )?;
                Some(replacement)
            }
            MoveEnd::Cycle => None,
        };
        Ok((moves, replacement))
    })
    .await??;
    let removed = displaced.map(|track| (track.id.clone(), track.file_path.clone()));
    let moved = db::relocate_tracks(state, moves, removed).await?;
    if let Some(track) = displaced {
        delete_track_derived_files(state, &track.id).await;
    }
    Ok(Relocation::Moved {
        tracks: moved,
        displaced: displaced.is_some(),
        replacement,
    })
}

fn copy_or_ambiguous(moves: Vec<TrackMove>) -> Relocation {
    // A surviving copy at its own registered path needs no relocation.
    if moves.len() == 1 {
        Relocation::Copy
    } else {
        ambiguous_moves(moves)
    }
}

fn ambiguous_moves(moves: Vec<TrackMove>) -> Relocation {
    Relocation::Ambiguous(
        moves
            .into_iter()
            .flat_map(|change| [change.from, change.to])
            .collect(),
    )
}

fn verify_destination(
    path: &Path,
    expected_inode: Option<i64>,
    signature: &str,
    hash: &str,
) -> Result<()> {
    let meta = if_present(std::fs::metadata(path))?.ok_or(AudioSourceChanged)?;
    verify_audio_source(&meta, expected_inode, Some(signature))?;
    ensure!(audio_content_matches(path, hash)?, AudioSourceChanged);
    Ok(())
}

pub(super) async fn normalize_existing_track(
    state: &AppState,
    track: &ScanTrack,
    path: &Path,
) -> Result<Option<(TrackDto, String)>> {
    // Most rows need neither a metadata edit nor equivalent filename cleanup.
    // Avoid allocating names for ASCII titles and already-trimmed single credits.
    if track.title.is_ascii()
        && track.artist.is_ascii()
        && !track.artist.contains(';')
        && track.artist.trim() == track.artist
        && path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .and_then(|stem| stem.split_once(" - "))
            .is_none_or(|(artist, title)| artist == track.artist && title == track.title)
    {
        return Ok(None);
    }
    let title = normalize_text(&track.title);
    let artist = normalize_artists(&track.artist);
    // Preserve saved filename choices; only normalize equivalent filename formatting.
    let target_path = normalized_artist_filename(path, &artist, &title);
    #[cfg(windows)]
    let target_path = target_path.filter(|_| !track.keep_filename);
    if title == track.title && artist == track.artist && target_path.is_none() {
        return Ok(None);
    }
    let _guard = state.mutation_lock(format!("track:{}", track.id)).await;
    // Only apply normalization to the audio snapshot we inspected.
    let Some(registered) = db::get_track(state, &track.id).await?.filter(|current| {
        current.file_path == track.file_path
            && current.file_signature == track.file_signature
            && current.title == track.title
            && current.artist == track.artist
    }) else {
        return Ok(None);
    };
    let target_path = available_target(state, target_path, Some(&track.id)).await?;
    if title == track.title && artist == track.artist && target_path.is_none() {
        return Ok(None);
    }
    if !can_write(&state.music_dir).await {
        return Ok(None);
    }
    let updated = publish_track_edit(
        state,
        registered,
        AudioUpdate {
            title: (title != track.title).then_some(title.as_str()),
            artist: (artist != track.artist).then_some(artist.as_str()),
            remove_section: None,
            cover_jpeg_path: None,
            target_path: target_path.as_deref(),
            standardize_tags: false,
            update_mtime: true,
        },
        None,
    )
    .await?;
    Ok(updated.map(|track| {
        let path = track.file_path.clone();
        (track.into(), path)
    }))
}

async fn available_target(
    state: &AppState,
    target: Option<PathBuf>,
    existing_id: Option<&str>,
) -> Result<Option<PathBuf>> {
    let Some(path) = target else {
        return Ok(None);
    };
    if fs::try_exists(&path).await?
        || db::registered_track_id(state, &path)
            .await?
            .is_some_and(|id| Some(id.as_str()) != existing_id)
    {
        return Ok(None);
    }
    Ok(Some(path))
}

fn normalized_artist_filename(path: &Path, artist: &str, title: &str) -> Option<PathBuf> {
    let (current_artist, current_title) = path
        .file_stem()
        .and_then(|value| value.to_str())
        .and_then(|stem| stem.split_once(" - "))?;
    let target = generated_filename_path(path, artist, title)?;
    let (target_artist, target_title) = target
        .file_stem()
        .and_then(|value| value.to_str())
        .and_then(|stem| stem.split_once(" - "))?;
    (normalize_text(current_title) == normalize_text(target_title)
        && parse_artists(current_artist) == parse_artists(target_artist))
    .then_some(target)
}

fn generated_filename_path(path: &Path, artist: &str, title: &str) -> Option<PathBuf> {
    let filename = generate_filename(artist, title, path.extension()?.to_str()?).ok()?;
    let target = path.with_file_name(filename);
    (target != path).then_some(target)
}
