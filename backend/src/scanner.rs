use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use futures_util::{TryStreamExt, pin_mut};
use serde_json::json;
use tokio::fs as async_fs;

use crate::{
    db::{self, ScanTrack, delete_track_row},
    derived::delete_track_derived_files,
    events::broadcast,
    files::{
        AudioSourceChanged, file_content_hash, file_signature, inode, is_audio_path,
        verify_audio_source,
    },
    media::{MediaMetadata, RejectedMedia, read_metadata},
    models::TrackDto,
    state::AppState,
    time::{now, system_time_secs},
};

mod paths;
mod registration;
mod watcher;
use paths::{audio_paths_in_dir, if_present, missing_path};
pub(crate) use registration::upsert_path;
use registration::{
    Relocation, normalize_existing_track, relocate_registered_paths, upsert_path_with_snapshot,
};
pub use watcher::watch_music_dir;

#[cfg(test)]
mod tests;

struct FileSnapshot {
    meta: fs::Metadata,
    mtime: i64,
    file_signature: String,
    content_hash: String,
    #[cfg(windows)]
    windows_identity: Option<String>,
}

impl FileSnapshot {
    #[cfg(windows)]
    fn same_windows_file(&self, track: &ScanTrack) -> bool {
        self.windows_identity.is_some()
            && self.windows_identity == track.windows_identity
            && self.content_hash == track.id
    }

    async fn verify(&self, path: &Path) -> Result<()> {
        verify_audio_source(
            &async_fs::metadata(path).await?,
            inode(&self.meta),
            Some(&self.file_signature),
        )?;
        Ok(())
    }
}

struct PendingTrack<'a> {
    track: &'a ScanTrack,
    path: PathBuf,
    snapshot: FileSnapshot,
}

#[derive(Default)]
struct PendingScan<'a> {
    discovered: Vec<(PathBuf, FileSnapshot)>,
    changed: Vec<PendingTrack<'a>>,
    unchanged: Vec<&'a ScanTrack>,
    #[cfg(windows)]
    missing_sources: HashMap<&'a str, PendingTrack<'a>>,
}

#[derive(Default)]
struct ScanIndex<'a> {
    by_path: HashMap<&'a str, &'a ScanTrack>,
    complete: HashMap<&'a str, &'a ScanTrack>,
    #[cfg(not(windows))]
    by_inode: HashMap<i64, Vec<&'a ScanTrack>>,
}

impl<'a> ScanIndex<'a> {
    fn new(tracks: &'a [ScanTrack]) -> Self {
        let mut index = Self {
            by_path: HashMap::with_capacity(tracks.len()),
            ..Self::default()
        };
        for track in tracks {
            index.by_path.insert(&track.file_path, track);
            if track.complete {
                index.complete.insert(&track.id, track);
            }
            #[cfg(not(windows))]
            if let Some(inode) = track.inode {
                index.by_inode.entry(inode).or_default().push(track);
            }
        }
        index
    }
}

/// Reconciles the music directory with the database and broadcasts changes.
///
/// Scanning can normalize filenames and embedded tags. Cache files remain under
/// `.cache`, and identical copies share one library entry.
/// Exact moves keep the track ID. Ambiguous move chains are left alone while
/// unrelated files continue to sync.
/// Shutdown stops the scan between files without pruning unvisited paths.
///
/// # Errors
/// Returns directory, media, database, or worker failures with operation context.
/// The directory identity persists across restarts. A replacement directory
/// must contain a known recording before it can replace a populated library.
/// Files for which ffprobe exits with code 1 are skipped and removed from the
/// library, not deleted. Launch, timeout, malformed-output, and abnormal-exit
/// failures abort scanning without removing the affected track's record.
///
/// # Panics
/// Panics if polled without a Tokio runtime with I/O and time enabled.
///
/// ```no_run
/// # async fn example(state: mus_backend::state::AppState) -> anyhow::Result<()> {
/// mus_backend::scanner::scan_music_dir(state).await?;
/// # Ok(())
/// # }
/// ```
pub async fn scan_music_dir(state: AppState) -> Result<()> {
    let _guard = state.mutation_lock("scanner".into()).await;
    if state.shutdown.is_cancelled() {
        return Ok(());
    }
    let root = checked_music_root(&state).await?;
    let mut current = HashSet::new();
    let mut pending = PendingScan::default();
    let tracks = db::scan_tracks(&state, None).await?;
    let existing = ScanIndex::new(&tracks);

    let paths = audio_paths_in_dir(&state.music_dir);
    pin_mut!(paths);
    let mut found = 0usize;
    while let Some((path, metadata)) = paths.try_next().await? {
        if state.shutdown.is_cancelled() {
            return Ok(());
        }
        found += 1;
        sync_discovered_path(
            &state,
            &existing,
            &mut current,
            &mut pending,
            path,
            metadata,
        )
        .await?;
    }
    tracing::info!("found {found} audio files");
    reconcile_scan(&state, &existing, &mut current, pending).await?;

    prune_missing_tracks(&state, &root, &tracks, |track| {
        !current.contains(&track.file_path)
    })
    .await
}

async fn sync_changed_paths(state: AppState, mut paths: Vec<PathBuf>) -> Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let _guard = state.mutation_lock("scanner".into()).await;
    if state.shutdown.is_cancelled() {
        return Ok(());
    }
    let root = checked_music_root(&state).await?;
    paths.sort();
    paths.dedup_by(|path, previous| path.starts_with(previous));
    let mut current = HashSet::new();
    let mut pending = PendingScan::default();
    let (paths, metadata) = tokio::task::spawn_blocking(move || {
        let metadata: Vec<_> = paths.iter().map(fs::metadata).collect();
        (paths, metadata)
    })
    .await?;
    // New files may have moved from anywhere. Directory changes also need
    // their descendants reconciled, so neither case can use a path-only lookup.
    let mut tracks = Vec::new();
    if paths
        .iter()
        .zip(&metadata)
        .all(|(path, meta)| is_audio_path(path) && meta.as_ref().is_ok_and(fs::Metadata::is_file))
    {
        tracks = db::scan_tracks(&state, Some(&paths)).await?;
    }
    let path_only = tracks.len() == paths.len();
    if !path_only {
        tracks = db::scan_tracks(&state, None).await?;
    }
    let mut existing = ScanIndex::new(&tracks);
    for (path, result) in paths.iter().zip(metadata) {
        if state.shutdown.is_cancelled() {
            return Ok(());
        }
        let Some(metadata) = if_present(result)
            .with_context(|| format!("failed to inspect changed path {}", path.display()))?
        else {
            continue;
        };
        if metadata.is_dir() {
            let paths = audio_paths_in_dir(path);
            pin_mut!(paths);
            while let Some((path, metadata)) = paths.try_next().await? {
                if state.shutdown.is_cancelled() {
                    return Ok(());
                }
                sync_discovered_path(
                    &state,
                    &existing,
                    &mut current,
                    &mut pending,
                    path,
                    metadata,
                )
                .await?;
            }
        } else if metadata.is_file() && is_audio_path(path) {
            sync_discovered_path(
                &state,
                &existing,
                &mut current,
                &mut pending,
                path.clone(),
                metadata,
            )
            .await?;
        }
    }
    let affected = |track: &ScanTrack| {
        paths
            .iter()
            .any(|path| Path::new(&track.file_path).starts_with(path))
    };
    let mut missing: HashSet<_> = pending
        .changed
        .iter()
        .filter(|item| item.track.complete && item.track.id != item.snapshot.content_hash)
        .filter(|item| !current.contains(&item.track.file_path))
        .map(|item| item.track.id.as_str())
        .collect();
    for track in &tracks {
        if track.complete
            && !current.contains(&track.file_path)
            && affected(track)
            && !regular_audio_source(&track.file_path).await?
            && still_registered(&state, track).await?
        {
            missing.insert(track.id.as_str());
        }
    }
    for (_, snapshot) in &pending.discovered {
        missing.remove(snapshot.content_hash.as_str());
    }
    #[cfg(windows)]
    for (&id, item) in &pending.missing_sources {
        if item.track.windows_identity.is_some() && !item.snapshot.same_windows_file(item.track) {
            missing.insert(id);
        } else {
            missing.remove(id);
        }
    }
    for item in &pending.changed {
        missing.remove(item.snapshot.content_hash.as_str());
    }
    let library;
    if !missing.is_empty() {
        if path_only {
            library = db::scan_tracks(&state, None).await?;
            existing = ScanIndex::new(&library);
        }
        recover_surviving_copies(&state, &existing, &mut current, &mut pending, missing).await?;
    }
    reconcile_scan(&state, &existing, &mut current, pending).await?;
    prune_missing_tracks(&state, &root, &tracks, |track| {
        !current.contains(&track.file_path) && affected(track)
    })
    .await
}

async fn recover_surviving_copies<'a>(
    state: &AppState,
    existing: &ScanIndex<'a>,
    current: &mut HashSet<String>,
    pending: &mut PendingScan<'a>,
    missing: HashSet<&'a str>,
) -> Result<()> {
    let inspected: HashSet<_> = pending
        .changed
        .iter()
        .map(|item| item.path.as_path())
        .collect();
    let mut copies = HashMap::new();
    let mut moves = HashMap::new();
    let mut remaining = missing.clone();
    let candidates = audio_paths_in_dir(&state.music_dir);
    pin_mut!(candidates);
    while !remaining.is_empty()
        && !state.shutdown.is_cancelled()
        && let Some((path, metadata)) = candidates.try_next().await?
    {
        let name = path.to_string_lossy();
        if current.contains(name.as_ref()) || inspected.contains(path.as_path()) {
            continue;
        }
        let registered = existing.by_path.get(name.as_ref()).copied();
        let signature = file_signature(&metadata);
        if cfg!(unix)
            && registered.is_some_and(|track| track.file_signature.as_deref() == Some(&signature))
        {
            continue;
        }
        let snapshot = match file_snapshot_from_metadata(&path, metadata, signature).await {
            Ok(snapshot) => snapshot,
            Err(error) => {
                scan_path_result(&path, Err(error)).await?;
                continue;
            }
        };
        let Some(&source) = existing.complete.get(snapshot.content_hash.as_str()) else {
            continue;
        };
        let id = source.id.as_str();
        if let Some(track) = registered {
            if track.id != id {
                moves.insert(
                    id,
                    PendingTrack {
                        track,
                        path,
                        snapshot,
                    },
                );
            }
        } else {
            #[cfg(windows)]
            if source.windows_identity.is_some() && !snapshot.same_windows_file(source) {
                copies.entry(id).or_insert((path, snapshot));
                continue;
            }
            copies.insert(id, (path, snapshot));
            remaining.remove(id);
        }
    }
    for mut id in missing {
        while !state.shutdown.is_cancelled() {
            if let Some((path, snapshot)) = copies.remove(id) {
                let result =
                    discover_unregistered(state, existing, current, pending, &path, snapshot).await;
                scan_path_result(&path, result).await?;
                break;
            }
            let Some(item) = moves.remove(id) else {
                break;
            };
            id = &item.track.id;
            pending.changed.push(item);
        }
    }
    Ok(())
}

async fn root_identity(root: &Path) -> Result<String> {
    let metadata = async_fs::metadata(root)
        .await
        .with_context(|| format!("music directory unavailable: {}", root.display()))?;
    ensure!(
        metadata.is_dir(),
        "music path is not a directory: {}",
        root.display()
    );
    let created = metadata
        .created()
        .ok()
        .and_then(crate::files::system_time_nanos);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!(
            "{}:{}:{}",
            metadata.dev(),
            metadata.ino(),
            created.unwrap_or_default()
        ))
    }
    #[cfg(not(unix))]
    {
        let created = created.context("music directory creation time unavailable")?;
        Ok(format!("{}:{created}", root.display()))
    }
}

async fn contains_library_audio(state: &AppState) -> Result<bool> {
    let paths = audio_paths_in_dir(&state.music_dir);
    pin_mut!(paths);
    while let Some((path, meta)) = paths.try_next().await? {
        if state.shutdown.is_cancelled() {
            return Ok(false);
        }
        let signature = file_signature(&meta);
        let snapshot = file_snapshot_from_metadata(&path, meta, signature).await?;
        if db::get_track_source(state, &snapshot.content_hash)
            .await?
            .is_some()
        {
            snapshot.verify(&path).await?;
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) async fn music_root_ready(state: &AppState) -> Result<bool> {
    let identity = root_identity(&state.music_dir).await?;
    let (previous, populated) = db::music_root(state).await?;
    if !populated {
        return Ok(true);
    }
    match previous {
        Some(previous) => Ok(previous == identity),
        None => contains_library_audio(state).await,
    }
}

pub(crate) async fn can_write_music(state: &AppState) -> bool {
    music_root_ready(state).await.unwrap_or(false)
        && crate::files::can_write(&state.music_dir).await
}

async fn checked_music_root(state: &AppState) -> Result<String> {
    let root = &state.music_dir;
    let identity = root_identity(root).await?;
    let (previous, populated) = db::music_root(state).await?;
    if previous.as_ref() != Some(&identity) {
        if populated {
            ensure!(
                contains_library_audio(state).await?,
                "cannot verify the library in this directory; check the music mount"
            );
            ensure!(
                identity == root_identity(root).await?,
                "music directory changed during scan"
            );
        }
        db::remember_music_root(state, identity.clone()).await?;
    }
    Ok(identity)
}

async fn prune_missing_tracks(
    state: &AppState,
    root: &str,
    tracks: &[ScanTrack],
    should_check: impl Fn(&ScanTrack) -> bool,
) -> Result<()> {
    for track in tracks {
        if state.shutdown.is_cancelled() {
            break;
        }
        if should_check(track) && !regular_audio_source(&track.file_path).await? {
            let _guard = state.mutation_lock(format!("track:{}", track.id)).await;
            ensure!(
                root_identity(&state.music_dir).await? == root,
                "music directory changed during scan"
            );
            unregister_locked(state, track, None).await?;
        }
    }
    Ok(())
}

async fn regular_audio_source(path: impl AsRef<Path>) -> std::io::Result<bool> {
    Ok(if_present(async_fs::metadata(path).await)?.is_some_and(|meta| meta.is_file()))
}

async fn sync_discovered_path<'a>(
    state: &AppState,
    existing: &ScanIndex<'a>,
    current: &mut HashSet<String>,
    pending: &mut PendingScan<'a>,
    path: PathBuf,
    metadata: fs::Metadata,
) -> Result<()> {
    let result = async {
        let name = path.to_string_lossy();
        if current.contains(name.as_ref()) {
            return Ok(());
        }
        let signature = file_signature(&metadata);
        if let Some(&track) = existing.by_path.get(name.as_ref()) {
            let same_signature = track.file_signature.as_deref() == Some(&signature);
            if !same_signature || cfg!(not(unix)) {
                let snapshot = file_snapshot_from_metadata(&path, metadata, signature).await?;
                #[cfg(windows)]
                if snapshot.content_hash == track.id
                    && snapshot.windows_identity != track.windows_identity
                {
                    db::refresh_windows_identity(state, track, snapshot.windows_identity.clone())
                        .await?;
                }
                if !same_signature || snapshot.content_hash != track.id {
                    pending.changed.push(PendingTrack {
                        track,
                        path: path.clone(),
                        snapshot,
                    });
                    return Ok(());
                }
            }
            pending.unchanged.push(track);
            current.insert(name.into_owned());
        } else {
            let snapshot = file_snapshot_from_metadata(&path, metadata, signature).await?;
            discover_unregistered(state, existing, current, pending, &path, snapshot).await?;
        }
        Ok(())
    }
    .await;
    scan_path_result(&path, result).await
}

async fn discover_unregistered<'a>(
    state: &AppState,
    existing: &ScanIndex<'a>,
    current: &mut HashSet<String>,
    pending: &mut PendingScan<'a>,
    path: &Path,
    snapshot: FileSnapshot,
) -> Result<()> {
    #[cfg(windows)]
    if let Some(&source) = existing.complete.get(snapshot.content_hash.as_str())
        && !regular_audio_source(&source.file_path).await?
    {
        if snapshot.same_windows_file(source)
            || !pending.missing_sources.contains_key(source.id.as_str())
        {
            pending.missing_sources.insert(
                &source.id,
                PendingTrack {
                    track: source,
                    path: path.to_path_buf(),
                    snapshot,
                },
            );
        }
        return Ok(());
    }
    if existing
        .complete
        .contains_key(snapshot.content_hash.as_str())
        && apply_relocation(
            state,
            current,
            &mut pending.discovered,
            path,
            None,
            &snapshot,
        )
        .await?
    {
        return Ok(());
    }
    current.insert(path.to_string_lossy().into_owned());
    pending.discovered.push((path.to_path_buf(), snapshot));
    Ok(())
}

async fn scan_path_result(path: &Path, result: Result<()>) -> Result<()> {
    if let Err(error) = &result
        && let Some(tag_error) = error.downcast_ref::<id3::Error>()
        && matches!(
            tag_error.kind,
            id3::ErrorKind::Parsing
                | id3::ErrorKind::StringDecoding(_)
                | id3::ErrorKind::UnsupportedFeature
        )
    {
        tracing::warn!(path = %path.display(), "skipping audio with unreadable ID3 tags");
        return Ok(());
    }
    if let Err(error) = &result
        && (error.is::<AudioSourceChanged>() || source_disappeared(path, error).await?)
    {
        tracing::debug!(path = %path.display(), "skipped changed or vanished audio path");
        return Ok(());
    }
    result.with_context(|| format!("failed to sync audio path {}", path.display()))
}

async fn source_disappeared(path: &Path, error: &anyhow::Error) -> Result<bool> {
    let not_found = error
        .chain()
        .filter_map(|error| error.downcast_ref::<std::io::Error>())
        .any(|error| missing_path(error.kind()));
    // A missing executable also produces NotFound; verify the audio path itself.
    Ok(not_found && !regular_audio_source(path).await?)
}

async fn still_registered(state: &AppState, track: &ScanTrack) -> Result<bool> {
    Ok(db::get_track_source(state, &track.id)
        .await?
        .is_some_and(|registered| registered.path == Path::new(&track.file_path)))
}

async fn unregister_locked(
    state: &AppState,
    track: &ScanTrack,
    rejected: Option<(&Path, &FileSnapshot)>,
) -> Result<()> {
    if !still_registered(state, track).await? {
        return Ok(());
    }
    if let Some((path, snapshot)) = rejected {
        snapshot.verify(path).await?;
    }
    if rejected.is_none_or(|(path, _)| path != Path::new(&track.file_path))
        && regular_audio_source(&track.file_path).await?
    {
        return Ok(());
    }
    delete_track_row(state, &track.id).await?;
    delete_track_derived_files(state, &track.id).await;
    broadcast_track_removed(state, track);
    Ok(())
}

fn broadcast_track_removed(state: &AppState, track: &ScanTrack) {
    broadcast(
        state,
        "track_deleted",
        Some(&format!("Removed '{}' from the library", track.title)),
        Some("info"),
        Some(json!({"id": track.id})),
    );
}

async fn resolve_changed_moves(
    state: &AppState,
    current: &mut HashSet<String>,
    pending: &[PendingTrack<'_>],
    discovered: &mut Vec<(PathBuf, FileSnapshot)>,
) -> Result<()> {
    // Resolve moves before edits. Otherwise a new file at a moved track's old
    // path could take its identity before the scanner reaches its new path.
    let incoming: HashSet<_> = pending
        .iter()
        .filter(|item| item.track.id != item.snapshot.content_hash)
        .map(|item| item.snapshot.content_hash.as_str())
        .collect();
    // Start at the displaced end of an open chain. Starting in its middle
    // could delete a track whose bytes survive at another changed path.
    let is_chain_start = |item: &PendingTrack<'_>| !incoming.contains(item.track.id.as_str());
    let ordered = pending
        .iter()
        .filter(|item| is_chain_start(item))
        .chain(pending.iter().filter(|item| !is_chain_start(item)));
    for PendingTrack {
        track,
        path,
        snapshot,
    } in ordered
    {
        if state.shutdown.is_cancelled() {
            return Ok(());
        }
        if current.contains(&track.file_path) || snapshot.content_hash == track.id {
            continue;
        }
        let result =
            apply_relocation(state, current, discovered, path, Some(track), snapshot).await;
        scan_path_result(path, result.map(|_| ())).await?;
    }
    Ok(())
}

async fn reconcile_scan(
    state: &AppState,
    existing: &ScanIndex<'_>,
    current: &mut HashSet<String>,
    mut pending: PendingScan<'_>,
) -> Result<()> {
    #[cfg(windows)]
    for PendingTrack {
        track,
        path,
        snapshot,
    } in pending.missing_sources.into_values()
    {
        if state.shutdown.is_cancelled() {
            return Ok(());
        }
        if snapshot.same_windows_file(track) {
            current.insert(track.file_path.clone());
            pending.discovered.push((path, snapshot));
            continue;
        }
        let result = apply_relocation(
            state,
            current,
            &mut pending.discovered,
            &path,
            None,
            &snapshot,
        )
        .await;
        scan_path_result(&path, result.map(|_| ())).await?;
    }
    resolve_changed_moves(state, current, &pending.changed, &mut pending.discovered).await?;
    pending
        .changed
        .retain(|item| !current.contains(&item.track.file_path));
    let mut inputs = HashMap::new();
    for snapshot in pending
        .discovered
        .iter()
        .map(|(_, snapshot)| snapshot)
        .chain(pending.changed.iter().map(|item| &item.snapshot))
    {
        *inputs
            .entry(snapshot.content_hash.clone())
            .or_insert(0usize) += 1;
    }
    for PendingTrack {
        track,
        path,
        snapshot,
    } in pending.changed
    {
        if state.shutdown.is_cancelled() {
            return Ok(());
        }
        if current.contains(&track.file_path) {
            continue;
        }
        let result = async {
            if track.id == snapshot.content_hash {
                if track.complete
                    || read_scan_metadata(state, Some((track, &snapshot)), &path)
                        .await?
                        .is_some()
                {
                    let _guard = state.mutation_lock(format!("track:{}", track.id)).await;
                    snapshot.verify(&path).await?;
                    current.insert(track.file_path.clone());
                    db::save_track_fingerprint(
                        state,
                        &track.id,
                        inode(&snapshot.meta),
                        &snapshot.file_signature,
                    )
                    .await?;
                }
            } else {
                register_discovered_path(state, current, &path, snapshot, Some(track), &inputs)
                    .await?;
            }
            Ok(())
        }
        .await;
        scan_path_result(&path, result).await?;
    }
    for (path, snapshot) in pending.discovered {
        if state.shutdown.is_cancelled() {
            return Ok(());
        }
        #[cfg(windows)]
        let moved = existing
            .complete
            .get(snapshot.content_hash.as_str())
            .copied()
            .filter(|track| snapshot.same_windows_file(track));
        #[cfg(not(windows))]
        let mut moved = None;
        #[cfg(not(windows))]
        if let Some(candidates) = inode(&snapshot.meta).and_then(|id| existing.by_inode.get(&id)) {
            for &track in candidates {
                if !current.contains(&track.file_path)
                    && !regular_audio_source(&track.file_path).await?
                {
                    moved = Some(track);
                    break;
                }
            }
        }
        let result =
            register_discovered_path(state, current, &path, snapshot, moved, &inputs).await;
        scan_path_result(&path, result).await?;
    }
    for track in pending.unchanged {
        if state.shutdown.is_cancelled() {
            return Ok(());
        }
        let path = Path::new(&track.file_path);
        let result = normalize_existing_track(state, track, path)
            .await
            .map(|updated| {
                if let Some((track_update, file_path)) = updated {
                    current.insert(file_path);
                    broadcast_track_update(state, track_update, &track.id);
                }
            });
        scan_path_result(path, result).await?;
    }
    Ok(())
}

async fn apply_relocation(
    state: &AppState,
    current: &mut HashSet<String>,
    discovered: &mut Vec<(PathBuf, FileSnapshot)>,
    path: &Path,
    previous: Option<&ScanTrack>,
    snapshot: &FileSnapshot,
) -> Result<bool> {
    match relocate_registered_paths(state, current, path, previous, snapshot).await? {
        Relocation::NotMoved => return Ok(false),
        Relocation::Copy => {
            if previous.is_some() {
                return Ok(false);
            }
            current.insert(path.to_string_lossy().into_owned());
        }
        Relocation::Ambiguous(paths) => {
            tracing::warn!(path = %path.display(), "skipped ambiguous audio moves");
            current.extend(paths);
        }
        Relocation::Moved {
            tracks,
            displaced,
            replacement,
        } => {
            if let Some(track) = previous.filter(|_| displaced) {
                broadcast_track_removed(state, track);
            }
            for moved in tracks {
                let id = moved.id.clone();
                broadcast_track_update(state, moved.into(), &id);
            }
            if let Some(replacement) = replacement {
                discovered.push(*replacement);
            }
        }
    }
    Ok(true)
}

async fn register_discovered_path(
    state: &AppState,
    current: &mut HashSet<String>,
    path: &Path,
    snapshot: FileSnapshot,
    previous: Option<&ScanTrack>,
    inputs: &HashMap<String, usize>,
) -> Result<()> {
    let name = path.to_string_lossy();
    let moved = previous.filter(|track| track.file_path != name);
    let registered = previous
        .filter(|track| track.file_path == name)
        .map(|track| (track, &snapshot));
    let Some(metadata) = read_scan_metadata(state, registered, path).await? else {
        return Ok(());
    };
    snapshot.verify(path).await?;
    current.insert(name.into_owned());
    if let Some(track) = moved {
        current.insert(track.file_path.clone());
    }
    let (track, is_new, registered_path) = upsert_path_with_snapshot(
        state,
        path,
        (
            moved.map(|track| track.title.clone()),
            moved.map(|track| track.artist.clone()),
        ),
        snapshot,
        metadata,
        previous,
        inputs,
    )
    .await?;
    if let Some(previous) = previous {
        if registered_path.is_some() {
            broadcast_track_update(state, track, &previous.id);
        }
    } else if is_new {
        let filename = track.filename.clone();
        broadcast(
            state,
            "track_added",
            Some(&filename),
            Some("info"),
            Some(json!(track)),
        );
    }
    Ok(())
}

pub(crate) fn broadcast_track_update(state: &AppState, track: TrackDto, previous_id: &str) {
    let mut payload = json!(track);
    payload["previous_id"] = json!(previous_id);
    broadcast(state, "track_updated", None, Some("info"), Some(payload));
}

async fn read_scan_metadata(
    state: &AppState,
    registered: Option<(&ScanTrack, &FileSnapshot)>,
    path: &Path,
) -> Result<Option<MediaMetadata>> {
    match read_metadata(path).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.is::<RejectedMedia>() => {
            let filename = path
                .file_name()
                .and_then(|value| value.to_str())
                .map_or_else(|| path.to_string_lossy(), std::borrow::Cow::Borrowed);
            tracing::warn!(
                filename = %filename,
                error = %error,
                "skipping unparseable audio file"
            );
            if let Some((track, snapshot)) = registered {
                let _guard = state.mutation_lock(format!("track:{}", track.id)).await;
                unregister_locked(state, track, Some((path, snapshot))).await?;
            }
            Ok(None)
        }
        Err(error) => {
            Err(error).with_context(|| format!("failed to inspect audio {}", path.display()))
        }
    }
}

async fn file_snapshot(path: &Path) -> Result<FileSnapshot> {
    let meta = async_fs::metadata(path).await?;
    let signature = file_signature(&meta);
    file_snapshot_from_metadata(path, meta, signature).await
}

async fn file_snapshot_from_metadata(
    path: &Path,
    meta: fs::Metadata,
    file_signature: String,
) -> Result<FileSnapshot> {
    let mtime = meta
        .modified()
        .ok()
        .and_then(system_time_secs)
        .unwrap_or_else(now);
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        Ok(FileSnapshot {
            meta,
            mtime,
            file_signature,
            content_hash: file_content_hash(&path)?,
            #[cfg(windows)]
            windows_identity: crate::files::windows_file_identity(&path),
        })
    })
    .await?
}
