use std::{
    fs,
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};

use axum::{
    body::{to_bytes, Body},
    http::Request,
    response::Response,
    Router,
};
use rusqlite::{params, Connection};
use tokio::sync::oneshot;
use tower::ServiceExt;

use crate::{
    app::{app, app_with_stream_digests},
    files::{file_content_hash, file_signature, inode},
    test_support::test_state,
};

use super::{hls_cache_dir, verified_hls_url, StatusCode, StreamDigests};

async fn get(router: &Router, url: &str) -> Response {
    router
        .clone()
        .oneshot(Request::get(url).body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn rebuild(router: &Router, root: &Path, playlist_url: &str) -> String {
    let pointer = root.join("current");
    let old = fs::read_to_string(&pointer).unwrap();
    fs::remove_file(root.join(&old).join("index.m3u8")).unwrap();
    let response = tokio::time::timeout(Duration::from_secs(10), get(router, playlist_url))
        .await
        .expect("rebuild did not finish");
    assert_eq!(response.status(), StatusCode::OK);
    let current = fs::read_to_string(pointer).unwrap();
    assert_ne!(current, old);
    current
}

enum SegmentCopy {
    Requested,
    Retained,
}

#[tokio::test]
async fn hls_pruning_during_uncached_segment_verification_preserves_playback() {
    verify_segment_during_pruning(SegmentCopy::Requested).await;
}

#[tokio::test]
async fn hls_pruning_during_retained_fallback_verification_preserves_playback() {
    verify_segment_during_pruning(SegmentCopy::Retained).await;
}

async fn verify_segment_during_pruning(copy: SegmentCopy) {
    let directory = tempfile::tempdir().unwrap();
    let state = test_state(
        directory.path().to_path_buf(),
        Connection::open_in_memory().unwrap(),
    );
    let source = state.music_dir.join("song.wav");
    let output = tokio::process::Command::new("ffmpeg")
        .args(["-nostdin", "-v", "error", "-f", "lavfi", "-i"])
        .args(["anullsrc=r=8000:cl=mono", "-t", "1"])
        .arg(&source)
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let id = file_content_hash(&source).unwrap();
    let metadata = fs::metadata(&source).unwrap();
    state.db.lock().unwrap().execute(
        "INSERT INTO track (id,title,artist,duration,file_path,added_at,inode,file_signature) VALUES (?1,'Song','Artist',1,?2,1,?3,?4)",
        params![
            id,
            source.to_str().unwrap(),
            inode(&metadata),
            file_signature(&metadata)
        ],
    ).unwrap();
    let playlist_url = verified_hls_url(&id, "index.m3u8");
    let router = app(state.clone());
    let root = hls_cache_dir(&state, &id);
    let response = get(&router, &playlist_url).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let playlist = std::str::from_utf8(&body).unwrap();
    let segment = playlist
        .lines()
        .find(|line| line.ends_with(".m4s"))
        .unwrap();
    let (old_generation, filename) = segment.split_once('/').unwrap();
    let original = fs::read(root.join(segment)).unwrap();
    let first_rebuild = rebuild(&router, &root, &playlist_url).await;
    let generations = match copy {
        SegmentCopy::Requested => vec![root.join(old_generation)],
        SegmentCopy::Retained => {
            let second_rebuild = rebuild(&router, &root, &playlist_url).await;
            assert!(!root.join(old_generation).exists());
            vec![root.join(first_rebuild), root.join(second_rebuild)]
        }
    };
    let targets: Vec<_> = generations.iter().map(|dir| dir.join(filename)).collect();

    let (started, verifying) = oneshot::channel();
    let (resume, paused) = mpsc::channel();
    let pause = Mutex::new(Some((started, paused)));
    let hashes = Arc::new(AtomicUsize::new(0));
    let observed = hashes.clone();
    let source_hashes = Arc::new(AtomicUsize::new(0));
    let observed_sources = source_hashes.clone();
    let observed_source = source.clone();
    let digests = StreamDigests::with_before_hash(move |path| {
        if path == observed_source.as_path() {
            observed_sources.fetch_add(1, Ordering::Relaxed);
        }
        if path.extension().is_some_and(|ext| ext == "m4s") {
            observed.fetch_add(1, Ordering::Relaxed);
        }
        if targets.iter().any(|target| target == path) {
            let (started, paused) = pause.lock().unwrap().take().unwrap();
            started.send(()).unwrap();
            paused.recv().unwrap();
        }
    });
    let segment_url = verified_hls_url(&id, segment);
    let router = app_with_stream_digests(state, digests);
    let segment_router = router.clone();
    let reader = tokio::spawn(async move { get(&segment_router, &segment_url).await });
    tokio::time::timeout(Duration::from_secs(5), verifying)
        .await
        .expect("segment did not enter uncached verification")
        .unwrap();
    assert_eq!(source_hashes.load(Ordering::Relaxed), 0);
    for _ in &generations {
        rebuild(&router, &root, &playlist_url).await;
    }
    assert!(generations.iter().all(|generation| !generation.exists()));
    assert_eq!(
        fs::read_dir(&root)
            .unwrap()
            .filter(|entry| entry.as_ref().unwrap().path().is_dir())
            .count(),
        2
    );
    resume.send(()).unwrap();

    let response = reader.await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(hashes.load(Ordering::Relaxed), 1);
    assert_eq!(source_hashes.load(Ordering::Relaxed), generations.len());
    assert_eq!(
        to_bytes(response.into_body(), usize::MAX).await.unwrap(),
        original
    );
}
