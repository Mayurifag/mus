//! HLS generation and cache lifecycle, independent of HTTP responses.

use std::{
    io::{self, Write},
    path::{Path, PathBuf},
};

use crate::{
    db::TrackSource,
    derived::{StreamDigests, VerifiedStreamSource},
    error::AppError,
    files::file_content_hash,
    state::AppState,
};
use anyhow::{Context, Result};

use super::{is_hls_segment, pinned_media, HLS_VERSION};

const HLS_SEGMENT_SECONDS: &str = "6";
const GENERATION_SUFFIX_LENGTH: usize = 22;
const CURRENT_POINTER: &str = "current";
const PENDING_CURRENT_POINTER: &str = ".current.pending";
const PENDING_PRUNE: &str = ".prune.pending";
const NO_PREVIOUS_GENERATION: &str = "-";
pub(super) const INVALID_GENERATION: &str = ".invalid";

pub(super) async fn ensure_hls_cache(
    state: &AppState,
    id: &str,
    source: TrackSource,
    digests: StreamDigests,
) -> Result<PathBuf, AppError> {
    let root = hls_cache_dir(state, id);
    let lookup_root = root.clone();
    let source_id = id.to_owned();
    let (dir, source, digests) = tokio::task::spawn_blocking(move || {
        digests.verify_source(&source, &source_id)?;
        if let Err(error) = discard_legacy_cache(&lookup_root) {
            tracing::warn!(path = %lookup_root.display(), %error, "failed to discard legacy HLS cache");
        }
        Ok::<_, AppError>((current_generation(&lookup_root)?, source, digests))
    })
    .await
    .context("HLS cache validation worker failed")??;
    if let Some(dir) = dir {
        return Ok(dir);
    }
    let source = VerifiedStreamSource::open(source, id.to_owned(), digests).await?;
    generate_hls(state, source, root).await
}

fn discard_legacy_cache(root: &Path) -> io::Result<()> {
    let Some(track_root) = root.parent() else {
        return Err(io::ErrorKind::InvalidInput.into());
    };
    let entries = match std::fs::read_dir(track_root) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        result => result?,
    };
    for entry in entries {
        let entry = entry?;
        if entry.file_type()?.is_file()
            && let Err(error) = std::fs::remove_file(entry.path())
            && error.kind() != io::ErrorKind::NotFound
        {
            return Err(error);
        }
    }
    Ok(())
}

fn current_generation(root: &Path) -> io::Result<Option<PathBuf>> {
    let Some(generation) = current_generation_name(root)? else {
        return Ok(None);
    };
    let dir = root.join(&generation);
    finish_publication_prune(root, &generation, &dir);
    if dir.join(INVALID_GENERATION).try_exists()? {
        return Ok(None);
    }
    let valid = std::fs::read_to_string(dir.join("index.m3u8"))
        .is_ok_and(|playlist| valid_playlist(&dir, &generation, &playlist));
    if valid && let Err(error) = discard_unpublished_artifacts(root) {
        tracing::warn!(path = %root.display(), %error, "failed to discard unpublished HLS artifacts");
    }
    Ok(valid.then_some(dir))
}

pub(super) fn current_generation_name(root: &Path) -> io::Result<Option<String>> {
    read_generation_pointer(&root.join(CURRENT_POINTER))
}

fn read_generation_pointer(path: &Path) -> io::Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(generation) if is_generation(&generation) => Ok(Some(generation)),
        Err(error)
            if !matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::InvalidData
            ) =>
        {
            Err(error)
        }
        _ => Ok(None),
    }
}

fn discard_unpublished_artifacts(root: &Path) -> io::Result<()> {
    discard_pending_publication(root)?;
    prune_cache_dirs(root, |name| {
        name.strip_prefix('.').is_some_and(is_generation)
    })?;
    Ok(())
}

fn discard_pending_publication(root: &Path) -> io::Result<()> {
    let pending = root.join(PENDING_CURRENT_POINTER);
    let metadata = match std::fs::symlink_metadata(&pending) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        result => result?,
    };
    if metadata.is_file()
        && let Some(generation) = read_generation_pointer(&pending)?
        && current_generation_name(root)?.as_deref() != Some(generation.as_str())
    {
        match std::fs::remove_dir_all(root.join(generation)) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            result => result?,
        }
    }
    match std::fs::remove_file(pending) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

async fn generate_hls(
    state: &AppState,
    source: VerifiedStreamSource,
    root: PathBuf,
) -> Result<PathBuf, AppError> {
    let staging_root = root.clone();
    let tmp = tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&staging_root)?;
        discard_unpublished_artifacts(&staging_root)?;
        tempfile::Builder::new()
            .prefix(".gen-")
            .rand_bytes(GENERATION_SUFFIX_LENGTH)
            .tempdir_in(staging_root)
    })
    .await
    .context("HLS staging failed")??;

    let mut command = source.ffmpeg()?;
    command
        .args([
            "-vn",
            "-map",
            "0:a:0",
            "-c:a",
            "aac",
            "-b:a",
            "160k",
            "-ac",
            "2",
            "-f",
            "hls",
            "-hls_time",
            HLS_SEGMENT_SECONDS,
            "-hls_playlist_type",
            "vod",
            "-hls_segment_type",
            "fmp4",
            "-hls_fmp4_init_filename",
            "init.mp4",
            "-hls_segment_filename",
            "segment-%05d.m4s",
        ])
        .arg("index.m3u8")
        .current_dir(tmp.path());

    source.encode(state, command, "HLS").await?;
    let dir = tokio::task::spawn_blocking(move || publish_generation(&root, tmp))
        .await
        .context("HLS cache publication worker failed")??;
    Ok(dir)
}

fn publish_generation(root: &Path, tmp: tempfile::TempDir) -> Result<PathBuf> {
    let generation = tmp
        .path()
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix('.'))
        .filter(|name| is_generation(name))
        .context("Invalid HLS staging name")?;
    let playlist = std::fs::read_to_string(tmp.path().join("index.m3u8"))
        .context("Cannot read FFmpeg HLS playlist")?;
    let mut pinned = String::with_capacity(playlist.len());
    for line in playlist.lines() {
        let line = line.trim();
        if line == "#EXT-X-MAP:URI=\"init.mp4\"" {
            pinned.push_str(&format!(
                "#EXT-X-MAP:URI=\"{generation}/{}\"",
                pin_media(tmp.path(), "init.mp4")?
            ));
        } else if is_hls_segment(line) {
            pinned.push_str(&format!("{generation}/{}", pin_media(tmp.path(), line)?));
        } else {
            pinned.push_str(line);
        }
        pinned.push('\n');
    }
    if !valid_playlist(tmp.path(), generation, &pinned) {
        anyhow::bail!("FFmpeg created incomplete HLS audio output");
    }
    std::fs::write(tmp.path().join("index.m3u8"), pinned)?;
    let previous = current_generation_name(root)?;
    std::fs::write(
        tmp.path().join(PENDING_PRUNE),
        previous.as_deref().unwrap_or(NO_PREVIOUS_GENERATION),
    )?;
    let mut pending = tempfile::Builder::new()
        .prefix(PENDING_CURRENT_POINTER)
        .rand_bytes(0)
        .tempfile_in(root)?;
    pending.write_all(generation.as_bytes())?;
    let dir = root.join(generation);
    std::fs::rename(tmp.path(), &dir)?;
    if let Err(error) = pending.persist(root.join(CURRENT_POINTER)) {
        if let Err(cleanup) = std::fs::remove_dir_all(&dir) {
            tracing::warn!(path = %dir.display(), error = %cleanup, "failed to remove unpublished HLS generation");
        }
        return Err(error.into());
    }
    finish_publication_prune(root, generation, &dir);
    Ok(dir)
}

fn finish_publication_prune(root: &Path, generation: &str, dir: &Path) {
    let prune = || -> io::Result<()> {
        let marker = dir.join(PENDING_PRUNE);
        let metadata = match std::fs::symlink_metadata(&marker) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            result => result?,
        };
        if !metadata.is_file() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let previous = std::fs::read_to_string(&marker)?;
        let keep = match previous.as_str() {
            NO_PREVIOUS_GENERATION => None,
            name if is_generation(name) && name != generation => Some(name),
            _ => return Err(io::ErrorKind::InvalidData.into()),
        };
        if prune_cache_dirs(root, |name| {
            is_generation(name) && name != generation && Some(name) != keep
        })? {
            std::fs::remove_file(marker)?;
        }
        Ok(())
    };
    if let Err(error) = prune() {
        tracing::warn!(path = %dir.display(), %error, "failed to finish pruning HLS generations");
    }
}

fn prune_cache_dirs(root: &Path, should_remove: impl Fn(&str) -> bool) -> io::Result<bool> {
    let mut complete = true;
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_name().to_str().is_some_and(&should_remove) && entry.file_type()?.is_dir() {
            let path = entry.path();
            if let Err(error) = std::fs::remove_dir_all(&path)
                && error.kind() != io::ErrorKind::NotFound
            {
                tracing::warn!(path = %path.display(), %error, "failed to prune HLS cache directory");
                complete = false;
            }
        }
    }
    Ok(complete)
}

fn valid_playlist(dir: &Path, generation: &str, playlist: &str) -> bool {
    let mut lines = playlist.trim_end().lines().map(str::trim);
    if lines.next() != Some("#EXTM3U") || lines.next_back() != Some("#EXT-X-ENDLIST") {
        return false;
    }
    let prefix = format!("{generation}/");
    let mut has_init = false;
    let mut has_segment = false;
    for line in lines {
        if line.starts_with("#EXT-X-MAP:") {
            let uri = line
                .strip_prefix("#EXT-X-MAP:URI=\"")
                .and_then(|uri| uri.strip_suffix('"'));
            if !uri.is_some_and(|uri| valid_media(dir, &prefix, uri, |name| name == "init.mp4")) {
                return false;
            }
            has_init = true;
        } else if !line.is_empty() && !line.starts_with('#') {
            if !has_init || !valid_media(dir, &prefix, line, is_hls_segment) {
                return false;
            }
            has_segment = true;
        }
    }
    has_segment
}

pub(super) fn is_generation(name: &str) -> bool {
    name.strip_prefix("gen-").is_some_and(|suffix| {
        suffix.len() == GENERATION_SUFFIX_LENGTH
            && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
    })
}

fn valid_media(dir: &Path, prefix: &str, uri: &str, valid_name: impl FnOnce(&str) -> bool) -> bool {
    let Some(name) = uri.strip_prefix(prefix) else {
        return false;
    };
    pinned_media(name).is_some_and(|(expected, _, filename)| {
        valid_name(filename) && media_size(&dir.join(name)) == Some(expected)
    })
}

fn pin_media(dir: &Path, name: &str) -> Result<String> {
    let path = dir.join(name);
    let size = media_size(&path).context("Missing HLS media file")?;
    let hash = file_content_hash(&path).context("Cannot hash HLS media file")?;
    let pinned = format!("{size}-{hash}-{name}");
    std::fs::rename(path, dir.join(&pinned)).context("Cannot pin HLS media file")?;
    Ok(pinned)
}

fn media_size(path: &Path) -> Option<u64> {
    let metadata = std::fs::metadata(path).ok()?;
    (metadata.is_file() && metadata.len() > 0).then_some(metadata.len())
}

pub(super) fn hls_cache_dir(state: &AppState, id: &str) -> PathBuf {
    state.data_dir.join(".cache/hls").join(id).join(HLS_VERSION)
}
