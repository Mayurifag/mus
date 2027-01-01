//! HTTP contracts exercised through the application router.

use std::{
    fs,
    io::Read,
    time::{Duration, UNIX_EPOCH},
};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, header},
};
use flate2::read::GzDecoder;
use mus_backend::{app::app, models::MusEvent, state::AppState};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

mod common;
use common::test_state;

const TRACK_ID: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const OTHER_TRACK_ID: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const MISSING_TRACK_ID: &str = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

struct TestApp {
    router: Router,
    state: AppState,
    _tmp: TempDir,
}

impl TestApp {
    async fn revalidate_tracks(&self, uri: &str, etag: &str) -> axum::response::Response {
        self.router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .header(header::IF_NONE_MATCH, etag)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    fn new() -> Self {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        fs::create_dir_all(data_dir.join("music")).unwrap();
        let state = test_state(data_dir, Connection::open_in_memory().unwrap());
        let router = app(state.clone());
        Self {
            router,
            state,
            _tmp: tmp,
        }
    }

    async fn with_scanned_root() -> Self {
        let app = Self::new();
        mus_backend::scanner::scan_music_dir(app.state.clone())
            .await
            .unwrap();
        app
    }

    async fn request(&self, method: Method, uri: &str, body: Body) -> axum::response::Response {
        self.router
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .body(body)
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    async fn get_with_gzip(&self, uri: &str) -> axum::response::Response {
        self.router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .header(header::ACCEPT_ENCODING, "gzip")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    async fn json(&self, method: Method, uri: &str, payload: Value) -> axum::response::Response {
        self.router
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(payload.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    fn insert_track(
        &self,
        id: &str,
        title: &str,
        artist: &str,
        file_path: &str,
        has_cover: bool,
        status: &str,
    ) {
        let conn = self.state.db.lock().unwrap();
        conn.execute(
            "INSERT INTO track (id,title,artist,duration,file_path,added_at,updated_at,has_cover,processing_status,last_error) VALUES (?1,?2,?3,?4,?5,1000,2000,?6,?7,?8)",
            params![id, title, artist, 180, file_path, has_cover, status, status.eq("ERROR").then_some("{\"message\":\"boom\"}")],
        )
        .unwrap();
    }

    fn set_tags(&self, track_id: &str, tags: &[&str]) {
        let conn = self.state.db.lock().unwrap();
        conn.execute(
            "DELETE FROM track_tag WHERE track_id = ?1",
            params![track_id],
        )
        .unwrap();
        for tag in tags {
            conn.execute(
                "INSERT INTO track_tag (track_id, tag_id) SELECT ?1, id FROM tag WHERE name = ?2",
                params![track_id, tag],
            )
            .unwrap();
        }
    }
}

async fn body_json(response: axum::response::Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
}

async fn gzip_body(response: axum::response::Response) -> Vec<u8> {
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let mut decoded = Vec::new();
    GzDecoder::new(bytes.as_ref())
        .read_to_end(&mut decoded)
        .unwrap();
    decoded
}

#[tokio::test]
async fn gzip_compresses_track_data_without_changing_it() {
    let app = TestApp::new();
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        "/music/song.mp3",
        false,
        "COMPLETE",
    );

    let plain = app
        .request(Method::GET, "/api/v1/tracks", Body::empty())
        .await;
    assert!(!plain.headers().contains_key(header::CONTENT_ENCODING));
    let expected = body_json(plain).await;

    let compressed = app.get_with_gzip("/api/v1/tracks").await;
    assert_eq!(compressed.headers()[header::CONTENT_ENCODING], "gzip");
    assert!(
        compressed.headers()[header::VARY]
            .to_str()
            .unwrap()
            .contains("accept-encoding")
    );
    let decoded: Value = serde_json::from_slice(&gzip_body(compressed).await).unwrap();
    assert_eq!(decoded, expected);
}

#[tokio::test]
async fn gzip_compresses_static_javascript() {
    let test_app = TestApp::new();
    let static_dir = test_app._tmp.path().join("static");
    let asset_dir = static_dir.join("_app/immutable");
    fs::create_dir_all(&asset_dir).unwrap();
    let script = "console.log('music');\n".repeat(100);
    fs::write(asset_dir.join("app.js"), &script).unwrap();
    let mut state = test_app.state.clone();
    state.static_dir = Some(static_dir);
    let response = app(state)
        .oneshot(
            Request::builder()
                .uri("/_app/immutable/app.js")
                .header(header::ACCEPT_ENCODING, "gzip")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.headers()[header::CONTENT_ENCODING], "gzip");
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "public, immutable, max-age=31536000"
    );
    assert_eq!(gzip_body(response).await, script.as_bytes());
}

#[tokio::test]
async fn gzip_skips_artwork_search_stream() {
    let app = TestApp::new();
    let response = app
        .get_with_gzip("/api/v1/artwork/search/stream?title=Song&artist=Artist")
        .await;

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/x-ndjson"
    );
    assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
}

#[tokio::test]
async fn missing_static_assets_are_not_cached_as_spa_pages() {
    let test_app = TestApp::new();
    let static_dir = test_app._tmp.path().join("static");
    fs::create_dir(&static_dir).unwrap();
    fs::write(static_dir.join("index.html"), "<html>mus</html>").unwrap();
    let mut state = test_app.state.clone();
    state.static_dir = Some(static_dir);
    let router = app(state);
    for path in ["/_app/immutable/missing.js", "/_app/version.json"] {
        let response = router
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        assert!(!response.headers().contains_key(header::CACHE_CONTROL));
    }
    let response = router
        .oneshot(
            Request::builder()
                .uri("/some/spa/route")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-cache");
}

#[tokio::test]
async fn file_responses_honor_range_and_conditional_requests() {
    let test_app = TestApp::new();
    let source = test_app.state.music_dir.join("song.mp3");
    fs::write(&source, b"audio").unwrap();
    let id = mus_backend::files::file_content_hash(&source).unwrap();
    test_app.insert_track(
        &id,
        "Song",
        "Artist",
        source.to_str().unwrap(),
        true,
        "COMPLETE",
    );
    let opus = test_app.state.data_dir.join(format!(".cache/opus/{id}"));
    fs::create_dir_all(&opus).unwrap();
    fs::write(opus.join("opus-96k-v1.opus"), b"0123456789").unwrap();
    fs::write(
        test_app.state.covers_dir.join(format!("{id}_small.webp")),
        b"0123456789",
    )
    .unwrap();
    for (path, validator, condition) in [
        (
            format!("/api/v1/tracks/{id}/opus-96k-v1.opus"),
            header::ETAG,
            header::IF_NONE_MATCH,
        ),
        (
            format!("/api/v1/tracks/{id}/covers/small.webp"),
            header::LAST_MODIFIED,
            header::IF_MODIFIED_SINCE,
        ),
    ] {
        let response = test_app
            .router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&path)
                    .header(header::RANGE, "bytes=2-5")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT, "{path}");
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 2-5/10");
        let validator = response.headers()[validator].clone();
        assert_eq!(
            to_bytes(response.into_body(), usize::MAX).await.unwrap(),
            &b"2345"[..]
        );
        let response = test_app
            .router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&path)
                    .header(condition, validator)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED, "{path}");
    }
}

#[tokio::test]
async fn lagged_event_streams_close_so_reconnection_can_refresh_the_library() {
    let app = TestApp::new();
    let response = app
        .request(Method::GET, "/api/v1/events/track-updates", Body::empty())
        .await;
    for _ in 0..200 {
        app.state
            .events
            .send(mus_backend::models::MusEvent {
                message_to_show: None,
                message_level: None,
                action_key: Some("track_added".into()),
                action_payload: None,
            })
            .unwrap();
    }
    let mut stream = response.into_body().into_data_stream();
    assert!(
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            futures_util::StreamExt::next(&mut stream),
        )
        .await
        .unwrap()
        .is_none()
    );
}

#[tokio::test]
async fn shutdown_closes_event_streams_and_drains_queued_edits() {
    use std::time::Duration;

    let app = TestApp::with_scanned_root().await;
    let original = app.state.music_dir.join("original.mp3");
    let destination = app.state.music_dir.join("Artist - Song.mp3");
    fs::write(&original, b"original audio").unwrap();
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        original.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    let guard = app.state.mutation_lock(format!("track:{TRACK_ID}")).await;
    let response = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{TRACK_ID}"),
            json!({"rename_file": true}),
        )
        .await;
    assert_eq!(body_json(response).await, json!({"status": "queued"}));

    let events = app
        .request(Method::GET, "/api/v1/events/track-updates", Body::empty())
        .await;
    app.state.shutdown.cancel();
    app.state.jobs.close();
    let body = tokio::time::timeout(
        Duration::from_secs(2),
        to_bytes(events.into_body(), usize::MAX),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(body.is_empty());
    assert_eq!(app.state.jobs.len(), 1);
    drop(guard);

    tokio::time::timeout(Duration::from_secs(5), app.state.jobs.wait())
        .await
        .unwrap();
    assert!(!original.exists());
    assert_eq!(fs::read(&destination).unwrap(), b"original audio");
    let track = mus_backend::db::get_track(&app.state, TRACK_ID)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(std::path::Path::new(&track.file_path), destination);
}

#[tokio::test]
async fn gzip_skips_event_and_audio_streams() {
    let app = TestApp::new();
    let events = app.get_with_gzip("/api/v1/events/track-updates").await;
    assert!(!events.headers().contains_key(header::CONTENT_ENCODING));
    assert!(
        events.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/event-stream")
    );

    let source = app.state.music_dir.join("song.mp3");
    fs::write(&source, b"audio").unwrap();
    let id = mus_backend::files::file_content_hash(&source).unwrap();
    app.insert_track(
        &id,
        "Song",
        "Artist",
        source.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    let audio = b"audio data".repeat(10);
    let opus_dir = app.state.data_dir.join(format!(".cache/opus/{id}"));
    fs::create_dir_all(&opus_dir).unwrap();
    fs::write(opus_dir.join("opus-96k-v1.opus"), &audio).unwrap();
    let response = app
        .get_with_gzip(&format!("/api/v1/tracks/{id}/opus-96k-v1.opus"))
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
    assert_eq!(
        to_bytes(response.into_body(), usize::MAX).await.unwrap(),
        audio
    );
}

#[tokio::test]
async fn missing_cut_tracks_do_not_allocate_mutation_locks() {
    let app = TestApp::new();
    for id in ["not-a-track", MISSING_TRACK_ID] {
        let info = app
            .request(
                Method::GET,
                &format!("/api/v1/tracks/{id}/cut-info"),
                Body::empty(),
            )
            .await;
        assert_eq!(info.status(), StatusCode::NOT_FOUND);
        let preview = app
            .json(
                Method::POST,
                &format!("/api/v1/tracks/{id}/cut-preview"),
                json!({"remove_section": {"start_seconds": 0.1, "end_seconds": 0.2}}),
            )
            .await;
        assert_eq!(preview.status(), StatusCode::NOT_FOUND);
    }
    assert!(app.state.mutation_locks.lock().await.is_empty());
}

#[tokio::test]
async fn mutation_locks_serialize_work_without_retaining_expired_keys() {
    let app = TestApp::new();
    let guard = app.state.mutation_lock("same-track".into()).await;
    let mut waiting = Box::pin(app.state.mutation_lock("same-track".into()));
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(20), &mut waiting)
            .await
            .is_err()
    );
    drop(guard);
    drop(
        tokio::time::timeout(std::time::Duration::from_secs(1), waiting)
            .await
            .unwrap(),
    );
    for i in 0..100 {
        let _guard = app.state.mutation_lock(format!("track-{i}")).await;
    }
    assert_eq!(app.state.mutation_locks.lock().await.len(), 1);
}

fn write_silent_wav(path: &std::path::Path) {
    let sample_rate = 8_000u32;
    let channels = 1u16;
    let bits_per_sample = 16u16;
    let samples = sample_rate;
    let data_len = samples * channels as u32 * bits_per_sample as u32 / 8;
    let mut data = Vec::new();
    data.extend_from_slice(b"RIFF");
    data.extend_from_slice(&(36 + data_len).to_le_bytes());
    data.extend_from_slice(b"WAVEfmt ");
    data.extend_from_slice(&16u32.to_le_bytes());
    data.extend_from_slice(&1u16.to_le_bytes());
    data.extend_from_slice(&channels.to_le_bytes());
    data.extend_from_slice(&sample_rate.to_le_bytes());
    data.extend_from_slice(
        &(sample_rate * channels as u32 * bits_per_sample as u32 / 8).to_le_bytes(),
    );
    data.extend_from_slice(&(channels * bits_per_sample / 8).to_le_bytes());
    data.extend_from_slice(&bits_per_sample.to_le_bytes());
    data.extend_from_slice(b"data");
    data.extend_from_slice(&data_len.to_le_bytes());
    data.resize(data.len() + data_len as usize, 0);
    fs::write(path, data).unwrap();
}

#[tokio::test]
async fn healthcheck_contract() {
    let app = TestApp::new();
    let response = app
        .request(Method::GET, "/api/healthcheck.json", Body::empty())
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body["status"], "healthy");
    assert!(body["timestamp"].as_i64().is_some());
}

#[tokio::test]
async fn cors_preflight_allows_credentialed_dev_origin() {
    let app = TestApp::new();
    let response = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/api/v1/player/state")
                .header(header::ORIGIN, "http://localhost:5174")
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert!(response.status().is_success());
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "http://localhost:5174"
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS],
        "true"
    );
}

#[tokio::test]
async fn cors_preflight_does_not_allow_unknown_origin() {
    let app = TestApp::new();
    let response = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/api/v1/player/state")
                .header(header::ORIGIN, "https://example.com")
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert!(
        response
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none()
    );
}

#[tokio::test]
async fn library_validator_tracks_committed_rows_tags_and_order() {
    let app = TestApp::new();
    let uri = "/api/v1/tracks";
    app.insert_track(TRACK_ID, "A", "Artist", "a.mp3", false, "COMPLETE");
    app.insert_track(OTHER_TRACK_ID, "B", "Artist", "b.mp3", false, "COMPLETE");
    let initial = app.get_with_gzip(uri).await;
    let mut etag = initial.headers()[header::ETAG].to_str().unwrap().to_owned();
    assert_eq!(initial.headers()[header::CACHE_CONTROL], "no-store");
    app.state
        .db
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO playerstate (id) VALUES (1);
             BEGIN; DELETE FROM track; ROLLBACK;",
        )
        .unwrap();
    let same = app.revalidate_tracks(uri, &etag).await;
    assert_eq!(same.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(same.headers()[header::ETAG], etag);
    assert!(to_bytes(same.into_body(), 0).await.unwrap().is_empty());
    let filtered = app
        .revalidate_tracks("/api/v1/tracks?category=ost", &etag)
        .await;
    assert_eq!(body_json(filtered).await, json!([]));
    for sql in [
        "UPDATE track SET title = 'Edited' WHERE title = 'A'",
        "INSERT INTO track_tag SELECT track.id,tag.id FROM track,tag WHERE title='Edited' AND name='ost'",
        "UPDATE tag SET display_name='Original' WHERE name='ost'",
        "UPDATE track SET rowid=3 WHERE title='Edited'",
        "DELETE FROM track_tag",
        "DELETE FROM track WHERE title='B'",
        "INSERT INTO track(id,title,artist,duration,file_path,added_at) VALUES ('c','C','Artist',1,'c.mp3',1)",
    ] {
        app.state.db.lock().unwrap().execute_batch(sql).unwrap();
        let changed = app.revalidate_tracks(uri, &etag).await;
        assert_eq!(changed.status(), StatusCode::OK, "{sql}");
        let next = changed.headers()[header::ETAG].to_str().unwrap();
        assert_ne!(etag, next, "{sql}");
        etag = next.to_owned();
        let expected = app.request(Method::GET, uri, Body::empty()).await;
        assert_eq!(body_json(changed).await, body_json(expected).await);
    }
}

#[tokio::test]
async fn library_validator_expires_when_the_database_reopens() {
    let app = TestApp::new();
    let path = app._tmp.path().join("test.db");
    let reopen = || {
        let mut conn = Connection::open(&path).unwrap();
        mus_backend::db::init_db(&mut conn).unwrap();
        *app.state.db.lock().unwrap() = conn;
    };
    reopen();
    let uri = "/api/v1/tracks";
    let initial = app.request(Method::GET, uri, Body::empty()).await;
    let etag = initial.headers()[header::ETAG].to_str().unwrap();
    reopen();
    assert_eq!(
        app.revalidate_tracks(uri, etag).await.status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn tracks_list_contract() {
    let app = TestApp::new();
    let file_path = app.state.music_dir.join("song.mp3");
    fs::write(&file_path, b"audio").unwrap();
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        file_path.to_str().unwrap(),
        true,
        "COMPLETE",
    );

    let response = app
        .request(Method::GET, "/api/v1/tracks", Body::empty())
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body.as_array().unwrap().len(), 1);
    assert_eq!(body[0]["title"], "Song");
    assert_eq!(body[0]["artist"], "Artist");
    assert_eq!(body[0]["filename"], "song.mp3");
    assert_eq!(body[0]["has_cover"], true);
    assert!(body[0].get("cover_thumbhash").is_none());
    assert!(body[0].get("added_at").is_none());
    assert!(body[0].get("file_path").is_none());
    assert_eq!(
        body[0]["cover_small_url"],
        format!("/api/v1/tracks/{TRACK_ID}/covers/small.webp")
    );
    assert_eq!(
        body[0]["cover_original_url"],
        format!("/api/v1/tracks/{TRACK_ID}/covers/original.webp")
    );
    assert_eq!(
        body[0]["opus_url"],
        format!("/api/v1/tracks/{TRACK_ID}/opus-96k-v1.opus")
    );
    assert_eq!(body[0]["tags"], json!([]));

    let thumbnail = app.state.covers_dir.join(format!("{TRACK_ID}_small.webp"));
    let mut webp = Vec::new();
    let pixels = [72, 140, 210].repeat(80 * 80);
    image_webp::WebPEncoder::new(&mut webp)
        .encode(&pixels, 80, 80, image_webp::ColorType::Rgb8)
        .unwrap();
    fs::write(&thumbnail, &webp).unwrap();
    mus_backend::db::backfill_cover_thumbhashes(
        &mut app.state.db.lock().unwrap(),
        &app.state.covers_dir,
    )
    .unwrap();

    let response = app
        .request(Method::GET, "/api/v1/tracks", Body::empty())
        .await;
    let body = body_json(response).await;
    let expected = thumbhash::rgba_to_thumb_hash(80, 80, &[72, 140, 210, 255].repeat(80 * 80));
    assert_eq!(
        body[0]["cover_thumbhash"],
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, expected)
    );
    assert_eq!(fs::read(thumbnail).unwrap(), webp);
    assert_eq!(fs::read(file_path).unwrap(), b"audio");
}

#[tokio::test]
async fn category_contract() {
    let app = TestApp::new();
    let file_path = app.state.music_dir.join("right-version.mp3");
    let other_path = app.state.music_dir.join("ai.mp3");
    fs::write(&file_path, b"audio").unwrap();
    fs::write(&other_path, b"audio").unwrap();
    app.insert_track(
        TRACK_ID,
        "Song (Right version)",
        "Artist",
        file_path.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    app.insert_track(
        OTHER_TRACK_ID,
        "Song (AI cover)",
        "Artist",
        other_path.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    app.set_tags(TRACK_ID, &["right-version"]);
    app.set_tags(OTHER_TRACK_ID, &["ai-cover"]);

    let right_version = app
        .request(
            Method::GET,
            "/api/v1/tracks?category=right-version",
            Body::empty(),
        )
        .await;
    assert_eq!(right_version.status(), StatusCode::OK);
    let body = body_json(right_version).await;
    assert_eq!(body.as_array().unwrap().len(), 1);
    assert_eq!(body[0]["id"], TRACK_ID);
    assert_eq!(body[0]["tags"][0]["name"], "right-version");

    let ai_cover = app
        .request(
            Method::GET,
            "/api/v1/tracks?category=ai-cover",
            Body::empty(),
        )
        .await;
    assert_eq!(ai_cover.status(), StatusCode::OK);
    let body = body_json(ai_cover).await;
    assert_eq!(body.as_array().unwrap().len(), 1);
    assert_eq!(body[0]["id"], OTHER_TRACK_ID);
}

#[tokio::test]
async fn patch_can_update_only_tags() {
    let app = TestApp::with_scanned_root().await;
    let file_path = app.state.music_dir.join("song.mp3");
    fs::write(&file_path, b"audio").unwrap();
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        file_path.to_str().unwrap(),
        false,
        "COMPLETE",
    );

    let response = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{TRACK_ID}"),
            json!({"tags": ["right-version", "right-version", "ai-cover", "cover", "ost", "mashup"]}),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);

    for _ in 0..20 {
        let count: i64 = app
            .state
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM track_tag WHERE track_id = ?1",
                params![TRACK_ID],
                |row| row.get(0),
            )
            .unwrap();
        if count == 5 {
            assert!(
                mus_backend::db::track_tags_finalized(&app.state, TRACK_ID)
                    .await
                    .unwrap()
            );
            {
                let mut conn = app.state.db.lock().unwrap();
                mus_backend::db::init_db(&mut conn).unwrap();
            }
            assert_eq!(
                mus_backend::db::get_track(&app.state, TRACK_ID)
                    .await
                    .unwrap()
                    .unwrap()
                    .tags
                    .len(),
                5
            );
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("tags were not updated");
}

#[tokio::test]
async fn patch_finalizes_an_explicit_empty_category_selection() {
    let app = TestApp::with_scanned_root().await;
    let file_path = app.state.music_dir.join("song.mp3");
    fs::write(&file_path, b"audio").unwrap();
    app.insert_track(
        TRACK_ID,
        "Song (cover)",
        "Artist",
        file_path.to_str().unwrap(),
        false,
        "COMPLETE",
    );

    let response = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{TRACK_ID}"),
            json!({"tags": []}),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while !mus_backend::db::track_tags_finalized(&app.state, TRACK_ID)
            .await
            .unwrap()
        {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();

    {
        let mut conn = app.state.db.lock().unwrap();
        mus_backend::db::init_db(&mut conn).unwrap();
    }
    assert!(
        mus_backend::db::get_track(&app.state, TRACK_ID)
            .await
            .unwrap()
            .unwrap()
            .tags
            .is_empty()
    );
}

#[tokio::test]
async fn patch_reinfers_tags_when_renaming_track() {
    let app = TestApp::with_scanned_root().await;
    let file_path = app.state.music_dir.join("song.wav");
    write_silent_wav(&file_path);
    app.insert_track(
        TRACK_ID,
        "Song (AI cover)",
        "Artist",
        file_path.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    app.set_tags(TRACK_ID, &["ai-cover"]);

    let response = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{TRACK_ID}"),
            json!({"title": "Song (cover)", "artist": "Artist", "rename_file": true}),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);

    for _ in 0..40 {
        let tags: Vec<String> = app
            .state
            .db
            .lock()
            .unwrap()
            .prepare(
                "SELECT tag.name FROM tag JOIN track_tag ON track_tag.tag_id = tag.id ORDER BY tag.name",
            )
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        if tags == ["cover"] {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("tags were not reinferred after rename");
}

#[tokio::test]
async fn editing_a_download_keeps_its_selected_categories() {
    let app = TestApp::with_scanned_root().await;
    let file_path = app.state.music_dir.join("song.wav");
    write_silent_wav(&file_path);
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        file_path.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    assert!(
        mus_backend::db::set_download_tags(&app.state, TRACK_ID, &file_path, &["ost".into()])
            .await
            .unwrap()
    );
    let response = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{TRACK_ID}"),
            json!({"title":"Song (cover)"}),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    for _ in 0..40 {
        let track = mus_backend::db::list_tracks(&app.state)
            .await
            .unwrap()
            .pop()
            .unwrap();
        if track.title == "Song (cover)" {
            assert_eq!(
                track
                    .tags
                    .iter()
                    .map(|tag| tag.name.as_str())
                    .collect::<Vec<_>>(),
                ["ost"]
            );
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("track update did not finish");
}

#[tokio::test]
async fn metadata_edits_publish_the_final_content_hash_and_preserve_references() {
    for rename_file in [false, true] {
        let app = TestApp::with_scanned_root().await;
        let path = app.state.music_dir.join("song.wav");
        write_silent_wav(&path);
        app.insert_track(
            TRACK_ID,
            "Song",
            "Artist",
            path.to_str().unwrap(),
            false,
            "COMPLETE",
        );
        app.set_tags(TRACK_ID, &["ost"]);
        app.json(
            Method::POST,
            "/api/v1/player/state",
            json!({
                "current_track_id": TRACK_ID, "progress_seconds": 0, "volume_level": 1,
                "is_muted": false, "is_playing": false, "is_shuffle": false, "is_repeat": false
            }),
        )
        .await;
        let mut events = app.state.events.subscribe();
        let response = app
            .json(
                Method::PATCH,
                &format!("/api/v1/tracks/{TRACK_ID}"),
                json!({"title": "Edited", "rename_file": rename_file, "tags": ["ost"]}),
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        let event = tokio::time::timeout(std::time::Duration::from_secs(10), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            event.action_key.as_deref(),
            Some("track_updated"),
            "{event:?}"
        );
        let payload = event.action_payload.unwrap();
        let final_path = if rename_file {
            app.state.music_dir.join("Artist - Edited.wav")
        } else {
            path
        };
        let hash = mus_backend::files::file_content_hash(&final_path).unwrap();
        assert_eq!(payload["previous_id"], TRACK_ID);
        assert_eq!(payload["id"], hash);
        assert_eq!(
            payload["filename"],
            final_path.file_name().unwrap().to_str().unwrap()
        );
        let track = mus_backend::db::get_track(&app.state, &hash)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(track.id, hash);
        assert_eq!(track.added_at, 1000);
        assert_eq!(track.tags[0].name, "ost");
        let player = app
            .request(Method::GET, "/api/v1/player/state", Body::empty())
            .await;
        assert_eq!(body_json(player).await["current_track_id"], hash);
        fs::copy(&final_path, app.state.music_dir.join("copy.wav")).unwrap();
        for _ in 0..2 {
            mus_backend::scanner::scan_music_dir(app.state.clone())
                .await
                .unwrap();
            assert_eq!(
                mus_backend::db::list_tracks(&app.state)
                    .await
                    .unwrap()
                    .len(),
                1
            );
            assert_eq!(
                mus_backend::db::get_track(&app.state, &hash)
                    .await
                    .unwrap()
                    .unwrap()
                    .file_path,
                final_path.to_string_lossy()
            );
            assert!(final_path.is_file());
        }
    }
}

async fn app_with_two_tagged_songs(songs: [(&str, &str); 2]) -> TestApp {
    use id3::{Tag, TagLike, Version};

    let app = TestApp::new();
    for (album, (title, artist)) in ["a", "b"].into_iter().zip(songs) {
        let directory = app.state.music_dir.join(album);
        fs::create_dir(&directory).unwrap();
        let path = directory.join("song.wav");
        write_silent_wav(&path);
        let mut tag = Tag::new();
        tag.set_title(title);
        tag.set_artist(artist);
        tag.write_to_path(&path, Version::Id3v23).unwrap();
    }
    mus_backend::scanner::scan_music_dir(app.state.clone())
        .await
        .unwrap();
    app
}

#[tokio::test]
async fn duplicate_producing_metadata_edits_preserve_the_original_file_and_library() {
    let app = app_with_two_tagged_songs([("Song A", "Artist"), ("Song B", "Artist")]).await;
    let first_path = app.state.music_dir.join("a/Artist - Song A.wav");
    let id = mus_backend::files::file_content_hash(&first_path).unwrap();
    let original_bytes = fs::read(&first_path).unwrap();
    let original_mtime = fs::metadata(&first_path).unwrap().modified().unwrap();
    app.set_tags(&id, &["ost"]);
    let mut events = app.state.events.subscribe();
    let response = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{id}"),
            json!({"title": "Song B", "rename_file": false}),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let event = tokio::time::timeout(std::time::Duration::from_secs(10), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.action_key.as_deref(), Some("track_update_failed"));
    assert_eq!(fs::read(&first_path).unwrap(), original_bytes);
    assert_eq!(
        fs::metadata(&first_path).unwrap().modified().unwrap(),
        original_mtime
    );
    assert!(
        event.action_payload.unwrap()["error"]
            .as_str()
            .unwrap()
            .contains("duplicate")
    );
    mus_backend::scanner::scan_music_dir(app.state.clone())
        .await
        .unwrap();
    let tracks = mus_backend::db::list_tracks(&app.state).await.unwrap();
    assert_eq!(tracks.len(), 2);
    let original = tracks.iter().find(|track| track.id == id).unwrap();
    assert_eq!(original.title, "Song A");
    assert_eq!(original.tags[0].name, "ost");
}

#[tokio::test]
async fn simultaneous_edits_with_identical_output_keep_both_tracks() {
    let app = app_with_two_tagged_songs([("Song A", "Artist"), ("Song B", "Artist")]).await;
    let mut events = app.state.events.subscribe();
    let tracks = mus_backend::db::list_tracks(&app.state).await.unwrap();
    assert_eq!(tracks.len(), 2);
    for track in &tracks {
        let response = app
            .json(
                Method::PATCH,
                &format!("/api/v1/tracks/{}", track.id),
                json!({"title": "Shared"}),
            )
            .await;
        assert_eq!(body_json(response).await["status"], "queued");
    }
    app.state.jobs.close();
    tokio::time::timeout(Duration::from_secs(10), app.state.jobs.wait())
        .await
        .unwrap();
    let tracks = mus_backend::db::list_tracks(&app.state).await.unwrap();
    assert_eq!(tracks.len(), 2);
    for track in &tracks {
        assert_eq!(
            mus_backend::files::file_content_hash(track.file_path.as_ref()).unwrap(),
            track.id
        );
    }
    let mut actions = [events.try_recv().unwrap(), events.try_recv().unwrap()];
    actions.sort_by(|a, b| a.action_key.cmp(&b.action_key));
    assert_eq!(
        actions[0].action_key.as_deref(),
        Some("track_update_failed")
    );
    assert_eq!(actions[1].action_key.as_deref(), Some("track_updated"));
}

#[tokio::test]
async fn scan_does_not_rename_a_track_edited_after_the_library_snapshot() {
    let app = app_with_two_tagged_songs([("First", "Artist"), ("Second", "Artist")]).await;
    let first = app.state.music_dir.join("Artist - First.wav");
    let old = app.state.music_dir.join("a/Artist - First.wav");
    fs::copy(&old, &first).unwrap();
    fs::remove_file(old).unwrap();
    let first_id = mus_backend::files::file_content_hash(&first).unwrap();
    let second = app.state.music_dir.join("b").join("Artist - Second.wav");
    let second_id = mus_backend::files::file_content_hash(&second).unwrap();
    let key = format!("track:{first_id}");
    let guard = app.state.mutation_lock(key.clone()).await;
    let scan = tokio::spawn(mus_backend::scanner::scan_music_dir(app.state.clone()));
    tokio::time::timeout(Duration::from_secs(5), async {
        while app.state.mutation_locks.lock().await[&key].strong_count() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let mut events = app.state.events.subscribe();
    let response = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{second_id}"),
            json!({"title": "Changed", "rename_file": false}),
        )
        .await;
    assert_eq!(body_json(response).await["status"], "queued");
    let edit = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(edit.action_key.as_deref(), Some("track_updated"));
    drop(guard);
    let result = scan.await.unwrap();
    assert!(
        second.is_file(),
        "scanner undid the filename choice: {result:?}"
    );
    result.unwrap();
    let id = mus_backend::files::file_content_hash(&second).unwrap();
    let track = mus_backend::db::get_track(&app.state, &id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(track.file_path, second.to_string_lossy());
    assert_eq!(track.title, "Changed");
}

#[tokio::test]
async fn scan_skips_normalization_that_would_duplicate_another_track() {
    let app = app_with_two_tagged_songs([("Song", " Artist "), ("Song", "Artist")]).await;
    let path = app.state.music_dir.join("a/Artist - Song.wav");
    let original = mus_backend::files::file_content_hash(&path).unwrap();
    let imported = app.state.music_dir.join("b/Artist - Song.wav");
    let imported_id = mus_backend::files::file_content_hash(&imported).unwrap();
    let bytes = fs::read(&imported).unwrap();
    let response = app
        .request(
            Method::DELETE,
            &format!("/api/v1/tracks/{imported_id}"),
            Body::empty(),
        )
        .await;
    assert!(response.status().is_success());
    fs::write(&imported, bytes).unwrap();
    app.state
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE track SET artist=' Artist ' WHERE id=?1",
            params![original],
        )
        .unwrap();
    for _ in 0..2 {
        mus_backend::scanner::scan_music_dir(app.state.clone())
            .await
            .unwrap();
        assert_eq!(
            mus_backend::files::file_content_hash(&path).unwrap(),
            original
        );
        assert_eq!(
            mus_backend::files::file_content_hash(&imported).unwrap(),
            imported_id
        );
        assert_eq!(
            mus_backend::db::list_tracks(&app.state)
                .await
                .unwrap()
                .len(),
            2
        );
    }
}

#[tokio::test]
async fn disconnected_library_reports_a_warning_and_rejects_deletion() {
    let app = TestApp::new();
    let path = app.state.music_dir.join("Song.wav");
    write_silent_wav(&path);
    mus_backend::scanner::scan_music_dir(app.state.clone())
        .await
        .unwrap();
    let id = mus_backend::files::file_content_hash(&path).unwrap();
    let offline = app.state.data_dir.join("offline");
    fs::rename(&app.state.music_dir, &offline).unwrap();
    fs::create_dir(&app.state.music_dir).unwrap();
    let info = app
        .request(Method::GET, "/api/v1/system/info", Body::empty())
        .await;
    let status = body_json(info).await;
    assert!(status["music_dir"]["warning"].is_string());
    assert_eq!(status["music_dir"]["can_write"], false);
    let permissions = app
        .request(Method::GET, "/api/v1/system/permissions", Body::empty())
        .await;
    assert_eq!(body_json(permissions).await["can_write_music_files"], false);
    let deletion = app
        .request(
            Method::DELETE,
            &format!("/api/v1/tracks/{id}"),
            Body::empty(),
        )
        .await;
    assert_eq!(deletion.status(), StatusCode::FORBIDDEN);
    let unrelated = app.state.music_dir.join("Song.wav");
    write_silent_wav(&unrelated);
    let mut bytes = fs::read(&unrelated).unwrap();
    bytes[45] = 64;
    fs::write(&unrelated, bytes).unwrap();
    let requeue = app
        .request(
            Method::POST,
            &format!("/api/v1/errors/tracks/{id}/requeue"),
            Body::empty(),
        )
        .await;
    assert_eq!(requeue.status(), StatusCode::FORBIDDEN);
    assert!(
        mus_backend::db::get_track(&app.state, &id)
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn system_info_reports_missing_music_directory() {
    let app = TestApp::new();
    fs::remove_dir(app.state.music_dir.clone()).unwrap();

    let response = app
        .request(Method::GET, "/api/v1/system/info", Body::empty())
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body["music_dir"]["exists"], false);
    assert_eq!(
        body["music_dir"]["warning"],
        "Music directory is missing. Check the /app_data/music mount."
    );
}

#[tokio::test]
async fn cut_preview_is_read_only_and_rejects_invalid_ranges() {
    let app = TestApp::with_scanned_root().await;
    let path = app.state.music_dir.join("song.wav");
    write_silent_wav(&path);
    let original = fs::read(&path).unwrap();
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        path.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    let response = app
        .request(
            Method::GET,
            &format!("/api/v1/tracks/{TRACK_ID}/cut-info"),
            Body::empty(),
        )
        .await;
    assert_eq!(body_json(response).await["duration_seconds"], 1.0);
    let response = app
        .json(
            Method::POST,
            &format!("/api/v1/tracks/{TRACK_ID}/cut-preview"),
            json!({"remove_section": {"start_seconds": 0.25, "end_seconds": 0.75}}),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "audio/wav");
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(&bytes[..4], b"RIFF");
    assert_eq!(fs::read(&path).unwrap(), original);
    for cut in [
        json!({"start_seconds": -1, "end_seconds": 0.5}),
        json!({"start_seconds": 0.5, "end_seconds": 0.25}),
        json!({"start_seconds": 0, "end_seconds": 2}),
        json!({"start_seconds": 0, "end_seconds": 1}),
    ] {
        for (method, uri, payload) in [
            (
                Method::POST,
                format!("/api/v1/tracks/{TRACK_ID}/cut-preview"),
                json!({"remove_section": cut}),
            ),
            (
                Method::PATCH,
                format!("/api/v1/tracks/{TRACK_ID}"),
                json!({"remove_section": cut}),
            ),
        ] {
            assert_eq!(
                app.json(method, &uri, payload).await.status(),
                StatusCode::BAD_REQUEST
            );
            assert_eq!(fs::read(&path).unwrap(), original);
        }
    }
}

#[tokio::test]
async fn cut_updates_duration_hash_and_events_without_reordering_the_track() {
    let app = TestApp::with_scanned_root().await;
    let path = app.state.music_dir.join("song.wav");
    write_silent_wav(&path);
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        path.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    app.set_tags(TRACK_ID, &["right-version"]);
    let mut events = app.state.events.subscribe();
    let response = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{TRACK_ID}"),
            json!({"remove_section": {"start_seconds": 0.25, "end_seconds": 0.75}}),
        )
        .await;
    assert_eq!(body_json(response).await["status"], "queued");
    let event = tokio::time::timeout(std::time::Duration::from_secs(10), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        event.action_key.as_deref(),
        Some("track_updated"),
        "{event:?}"
    );
    let payload = event.action_payload.unwrap();
    assert_eq!(payload["previous_id"], TRACK_ID);
    assert_eq!(payload["tags"][0]["name"], "right-version");
    assert_ne!(payload["id"], TRACK_ID);
    assert_eq!(payload["duration"], 0); // Existing API durations are whole seconds.
    let new_id = payload["id"].as_str().unwrap();
    let conn = app.state.db.lock().unwrap();
    let added_at: i64 = conn
        .query_row(
            "SELECT added_at FROM track WHERE id = ?1",
            params![new_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(added_at, 1000);
    assert_eq!(
        mus_backend::files::file_content_hash(&path).unwrap(),
        new_id
    );
}

#[tokio::test]
async fn failed_sqlite_commit_restores_audio_name_and_fingerprint_for_retry() {
    for edit in [
        json!({"rename_file":true}),
        json!({"title":"Shorter", "rename_file":true,
               "remove_section":{"start_seconds":0.25,"end_seconds":0.75}}),
    ] {
        let app = TestApp::new();
        let original = app.state.music_dir.join("song.wav");
        write_silent_wav(&original);
        mus_backend::scanner::scan_music_dir(app.state.clone())
            .await
            .unwrap();
        let before = fs::read(&original).unwrap();
        let metadata = fs::metadata(&original).unwrap();
        let id = mus_backend::files::file_content_hash(&original).unwrap();
        assert!(
            mus_backend::db::set_download_tags(&app.state, &id, &original, &["ost".into()])
                .await
                .unwrap()
        );
        app.state.db.lock().unwrap().execute_batch(
            "CREATE TABLE commit_check (track_id TEXT REFERENCES track(id) DEFERRABLE INITIALLY DEFERRED);
             CREATE TRIGGER reject_edit AFTER UPDATE OF file_path ON track
             BEGIN INSERT INTO commit_check VALUES ('missing'); END;"
        ).unwrap();
        let mut events = app.state.events.subscribe();
        let uri = format!("/api/v1/tracks/{id}");
        let response = app.json(Method::PATCH, &uri, edit.clone()).await;
        assert_eq!(body_json(response).await["status"], "queued");
        let event = tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.action_key.as_deref(), Some("track_update_failed"));
        assert!(
            event.action_payload.unwrap()["error"]
                .as_str()
                .unwrap()
                .contains("FOREIGN KEY")
        );
        assert_eq!(fs::read(&original).unwrap(), before);
        assert_eq!(fs::read_dir(&app.state.music_dir).unwrap().count(), 1);
        let restored = fs::metadata(&original).unwrap();
        assert_eq!(restored.modified().unwrap(), metadata.modified().unwrap());
        assert_eq!(
            mus_backend::files::inode(&restored),
            mus_backend::files::inode(&metadata)
        );
        let track = mus_backend::db::get_track(&app.state, &id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(track.file_path, original.to_string_lossy());
        assert_eq!(
            track.file_signature,
            Some(mus_backend::files::file_signature(&restored))
        );
        assert_eq!(track.tags[0].name, "ost");
        app.state
            .db
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER reject_edit")
            .unwrap();
        let retry = app.json(Method::PATCH, &uri, edit).await;
        assert_eq!(body_json(retry).await["status"], "queued");
        let event = tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            event.action_key.as_deref(),
            Some("track_updated"),
            "{event:?}"
        );
        assert!(!original.exists());
        assert!(
            !fs::read_dir(app.state.data_dir.join(".cache"))
                .unwrap()
                .any(|entry| {
                    entry
                        .unwrap()
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".mus-backup-")
                })
        );
    }
}

#[tokio::test]
async fn stale_track_requests_reject_replacement_audio_before_scanner_reconciliation() {
    let app = TestApp::new();
    let path = app.state.music_dir.join("Song.wav");
    write_silent_wav(&path);
    mus_backend::scanner::scan_music_dir(app.state.clone())
        .await
        .unwrap();
    let id = mus_backend::files::file_content_hash(&path).unwrap();

    let opus_url = format!("/api/v1/tracks/{id}/opus-96k-v1.opus");
    assert_eq!(
        app.request(Method::HEAD, &opus_url, Body::empty())
            .await
            .status(),
        StatusCode::OK
    );

    let mut audio = fs::read(&path).unwrap();
    audio[45] = 64;
    let mtime = fs::metadata(&path).unwrap().modified().unwrap();
    fs::write(&path, audio).unwrap();
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    let replacement_id = mus_backend::files::file_content_hash(&path).unwrap();
    assert_ne!(replacement_id, id);

    let response = app.request(Method::HEAD, &opus_url, Body::empty()).await;
    assert_eq!(response.status(), StatusCode::CONFLICT);

    let uri = format!("/api/v1/tracks/{id}");
    let info = app
        .request(Method::GET, &format!("{uri}/cut-info"), Body::empty())
        .await;
    assert_eq!(info.status(), StatusCode::CONFLICT);
    let mut events = app.state.events.subscribe();
    for edit in [json!({"rename_file": true}), json!({"title": "Changed"})] {
        let response = app.json(Method::PATCH, &uri, edit).await;
        assert_eq!(body_json(response).await["status"], "queued");
        let event = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.action_key.as_deref(), Some("track_update_failed"));
        assert_eq!(
            mus_backend::files::file_content_hash(&path).unwrap(),
            replacement_id
        );
    }
    let deletion = app.request(Method::DELETE, &uri, Body::empty()).await;
    assert_eq!(deletion.status(), StatusCode::CONFLICT);
    assert_eq!(
        mus_backend::files::file_content_hash(&path).unwrap(),
        replacement_id
    );

    fs::remove_dir_all(app.state.data_dir.join(format!(".cache/opus/{id}"))).unwrap();
    assert_eq!(
        app.request(Method::HEAD, &opus_url, Body::empty())
            .await
            .status(),
        StatusCode::CONFLICT
    );

    mus_backend::scanner::scan_music_dir(app.state.clone())
        .await
        .unwrap();
    assert_eq!(
        app.request(Method::GET, &opus_url, Body::empty())
            .await
            .status(),
        StatusCode::NOT_FOUND
    );

    let new_opus_url = format!("/api/v1/tracks/{replacement_id}/opus-96k-v1.opus");
    assert_eq!(
        app.request(Method::HEAD, &new_opus_url, Body::empty())
            .await
            .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn failed_stream_encodes_return_only_a_public_error() {
    let app = TestApp::new();
    let path = app.state.music_dir.join("broken.wav");
    fs::write(&path, b"unreadable audio").unwrap();
    let id = mus_backend::files::file_content_hash(&path).unwrap();
    app.insert_track(
        &id,
        "Song",
        "Artist",
        path.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    let response = app
        .request(
            Method::GET,
            &format!("/api/v1/tracks/{id}/opus-96k-v1.opus"),
            Body::empty(),
        )
        .await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        body_json(response).await["detail"],
        "Cannot encode Opus audio"
    );
}

#[tokio::test]
async fn opus_preload_warms_a_seekable_stream_without_a_body() {
    let app = TestApp::new();
    let path = app.state.music_dir.join("song.wav");
    write_silent_wav(&path);
    let id = mus_backend::files::file_content_hash(&path).unwrap();
    app.insert_track(
        &id,
        "Song",
        "Artist",
        path.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    let url = format!("/api/v1/tracks/{id}/opus-96k-v1.opus");
    let cache = app
        .state
        .data_dir
        .join(format!(".cache/opus/{id}/opus-96k-v1.opus"));

    let head = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::HEAD)
                .uri(&url)
                .header(header::RANGE, "bytes=0-1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(head.status(), StatusCode::OK);
    assert_eq!(head.headers()[header::CONTENT_TYPE], "audio/ogg");
    assert_eq!(
        head.headers()[header::CACHE_CONTROL],
        "private, max-age=31536000, immutable"
    );
    assert_eq!(head.headers()[header::ACCEPT_RANGES], "bytes");
    assert!(!head.headers().contains_key(header::CONTENT_RANGE));
    let etag = head.headers()[header::ETAG].clone();
    assert!(to_bytes(head.into_body(), 0).await.unwrap().is_empty());
    let encoded = fs::read(&cache).unwrap();
    assert!(encoded.starts_with(b"OggS"));
    assert!(encoded.windows(8).any(|bytes| bytes == b"OpusHead"));

    let suffix = app
        .router
        .clone()
        .oneshot(
            Request::get(&url)
                .header(header::RANGE, format!("bytes=-{}", encoded.len() + 1))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(suffix.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        to_bytes(suffix.into_body(), encoded.len()).await.unwrap(),
        encoded
    );

    let unchanged = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri(&url)
                .header(header::IF_NONE_MATCH, etag.clone())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(
        unchanged.headers()[header::CACHE_CONTROL],
        "private, max-age=31536000, immutable"
    );
    assert!(to_bytes(unchanged.into_body(), 0).await.unwrap().is_empty());

    let response = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri(&url)
                .header(header::RANGE, "bytes=64-127")
                .header(header::IF_RANGE, &etag)
                .header(header::ACCEPT_ENCODING, "gzip")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        response.headers()[header::CONTENT_RANGE],
        format!("bytes 64-127/{}", encoded.len())
    );
    assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
    assert_eq!(
        to_bytes(response.into_body(), 64).await.unwrap().as_ref(),
        &encoded[64..128]
    );

    fs::remove_file(&cache).unwrap();
    let rebuilt = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri(&url)
                .header(header::RANGE, "bytes=64-127")
                .header(header::IF_RANGE, "\"old-stream\"")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rebuilt.status(), StatusCode::OK);
    assert!(!rebuilt.headers().contains_key(header::CONTENT_RANGE));
    assert_eq!(rebuilt.headers()[header::ETAG], etag);
    assert_eq!(
        to_bytes(rebuilt.into_body(), encoded.len())
            .await
            .unwrap()
            .as_ref(),
        encoded
    );

    fs::set_times(
        &cache,
        fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000)),
    )
    .unwrap();
    let date_only = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri(&url)
                .header(header::IF_MODIFIED_SINCE, "Tue, 14 Nov 2023 22:14:00 GMT")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(date_only.status(), StatusCode::OK);
    assert!(!date_only.headers().contains_key(header::LAST_MODIFIED));
    assert_eq!(
        to_bytes(date_only.into_body(), encoded.len())
            .await
            .unwrap()
            .as_ref(),
        encoded
    );

    let deleted = app
        .request(
            Method::DELETE,
            &format!("/api/v1/tracks/{id}"),
            Body::empty(),
        )
        .await;
    assert_eq!(deleted.status(), StatusCode::ACCEPTED);
    assert!(!cache.exists());
    let missing = app.request(Method::GET, &url, Body::empty()).await;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn opus_etag_changes_when_replacement_has_same_size_and_mtime() {
    let app = TestApp::new();
    let source = app.state.music_dir.join("song.wav");
    write_silent_wav(&source);
    let id = mus_backend::files::file_content_hash(&source).unwrap();
    app.insert_track(
        &id,
        "Song",
        "Artist",
        source.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    let url = format!("/api/v1/tracks/{id}/opus-96k-v1.opus");
    let cache = app.state.data_dir.join(format!(".cache/opus/{id}"));
    fs::create_dir_all(&cache).unwrap();
    let cached = cache.join("opus-96k-v1.opus");
    let replacement = cache.join("replacement.opus");
    let mtime = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    for (tone, file) in [(440, &cached), (880, &replacement)] {
        let output = tokio::process::Command::new("ffmpeg")
            .args(["-nostdin", "-v", "error", "-f", "lavfi", "-i"])
            .arg(format!("sine=frequency={tone}:duration=1"))
            .args(["-c:a", "libopus", "-b:a", "96k", "-vbr", "off"])
            .arg(file)
            .output()
            .await
            .unwrap();
        assert!(output.status.success(), "{:?}", output.stderr);
        fs::set_times(file, fs::FileTimes::new().set_modified(mtime)).unwrap();
    }
    let original = fs::read(&cached).unwrap();
    let updated = fs::read(&replacement).unwrap();
    assert_ne!(original, updated);
    assert_eq!(original.len(), updated.len());
    let head = app.request(Method::HEAD, &url, Body::empty()).await;
    assert_eq!(head.status(), StatusCode::OK);
    let etag = head.headers()[header::ETAG].clone();
    fs::rename(replacement, &cached).unwrap();

    let response = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri(&url)
                .header(header::IF_NONE_MATCH, &etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let replacement_etag = response.headers()[header::ETAG].clone();
    assert_ne!(replacement_etag, etag);
    assert_eq!(
        to_bytes(response.into_body(), updated.len()).await.unwrap(),
        updated
    );

    fs::write(&cached, &original).unwrap();
    fs::set_times(&cached, fs::FileTimes::new().set_modified(mtime)).unwrap();
    let response = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri(&url)
                .header(header::IF_NONE_MATCH, &replacement_etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::ETAG], etag);
    assert_eq!(
        to_bytes(response.into_body(), original.len())
            .await
            .unwrap(),
        original
    );
}

#[tokio::test]
async fn covers_contract() {
    let app = TestApp::new();
    let missing = app
        .request(
            Method::GET,
            &format!("/api/v1/tracks/{TRACK_ID}/covers/small.webp"),
            Body::empty(),
        )
        .await;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        body_json(missing).await,
        json!({"detail": "Cover not found"})
    );

    fs::write(
        app.state.covers_dir.join(format!("{TRACK_ID}_small.webp")),
        b"small",
    )
    .unwrap();
    let response = app
        .request(
            Method::GET,
            &format!("/api/v1/tracks/{TRACK_ID}/covers/small.webp"),
            Body::empty(),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
    assert_eq!(response.headers()[header::CONTENT_TYPE], "image/webp");
}

#[tokio::test]
async fn track_update_delete_contract() {
    let app = TestApp::with_scanned_root().await;
    let not_found = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{MISSING_TRACK_ID}"),
            json!({"title": "Nope"}),
        )
        .await;
    assert_eq!(not_found.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        body_json(not_found).await,
        json!({"detail": "Track not found"})
    );

    let file_path = app.state.music_dir.join("song.mp3");
    fs::write(&file_path, b"audio").unwrap();
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        file_path.to_str().unwrap(),
        false,
        "COMPLETE",
    );

    let unchanged = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{TRACK_ID}"),
            json!({"title": "Song", "artist": "Artist"}),
        )
        .await;
    assert_eq!(unchanged.status(), StatusCode::OK);
    assert_eq!(body_json(unchanged).await, json!({"status": "no_changes"}));

    let duplicate_path = app.state.music_dir.join("Artist - Taken.mp3");
    fs::write(&duplicate_path, b"taken").unwrap();
    let duplicate_rename = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{TRACK_ID}"),
            json!({"title": "Taken", "artist": "Artist", "rename_file": true}),
        )
        .await;
    assert_eq!(duplicate_rename.status(), StatusCode::CONFLICT);
    assert_eq!(
        body_json(duplicate_rename).await,
        json!({"detail": "A file with this name already exists"})
    );

    let covers = ["small", "original"]
        .map(|size| app.state.covers_dir.join(format!("{TRACK_ID}_{size}.webp")));
    for cover in &covers {
        fs::write(cover, b"cover").unwrap();
    }
    let deleted = app
        .request(
            Method::DELETE,
            &format!("/api/v1/tracks/{TRACK_ID}"),
            Body::empty(),
        )
        .await;
    assert_eq!(deleted.status(), StatusCode::ACCEPTED);
    assert!(covers.iter().all(|cover| !cover.exists()));
}

#[tokio::test]
async fn queued_edit_failure_preserves_the_track_and_allows_a_later_edit() {
    let app = TestApp::with_scanned_root().await;
    let original = app.state.music_dir.join("original.mp3");
    let destination = app.state.music_dir.join("Artist - Song.mp3");
    fs::write(&original, b"original audio").unwrap();
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        original.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    app.set_tags(TRACK_ID, &["cover"]);
    let before = body_json(
        app.request(Method::GET, "/api/v1/tracks", Body::empty())
            .await,
    )
    .await;
    let sse = app
        .request(Method::GET, "/api/v1/events/track-updates", Body::empty())
        .await;
    assert_eq!(sse.status(), StatusCode::OK);
    let mut stream = sse.into_body().into_data_stream();

    for expected_action in ["track_update_failed", "track_updated"] {
        let guard = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            app.state.mutation_lock(format!("track:{TRACK_ID}")),
        )
        .await
        .unwrap();
        let response = app
            .json(
                Method::PATCH,
                &format!("/api/v1/tracks/{TRACK_ID}"),
                json!({"rename_file": true, "tags": ["cover"]}),
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(body_json(response).await, json!({"status": "queued"}));
        if expected_action == "track_update_failed" {
            // Another writer takes the name after validation, before the worker runs.
            fs::write(&destination, b"competing audio").unwrap();
        }
        drop(guard);

        let chunk = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            futures_util::StreamExt::next(&mut stream),
        )
        .await
        .unwrap()
        .unwrap()
        .unwrap();
        let text = std::str::from_utf8(&chunk).unwrap();
        let event: Value =
            serde_json::from_str(text.strip_prefix("data: ").unwrap().trim_end()).unwrap();
        assert_eq!(event["action_key"], expected_action, "{event}");
        assert_eq!(event["action_payload"]["id"], TRACK_ID);
        if expected_action == "track_update_failed" {
            assert_eq!(event["message_level"], "error");
            assert_eq!(
                event["action_payload"]["error"],
                "A file with this name already exists"
            );
            assert_eq!(fs::read(&original).unwrap(), b"original audio");
            assert_eq!(fs::read(&destination).unwrap(), b"competing audio");
            assert_eq!(
                body_json(
                    app.request(Method::GET, "/api/v1/tracks", Body::empty())
                        .await
                )
                .await,
                before
            );
            assert!(
                !mus_backend::db::track_tags_finalized(&app.state, TRACK_ID)
                    .await
                    .unwrap()
            );
            fs::remove_file(&destination).unwrap();
        } else {
            assert_eq!(event["action_payload"]["previous_id"], TRACK_ID);
            assert!(!original.exists());
            assert_eq!(fs::read(&destination).unwrap(), b"original audio");
            let track = mus_backend::db::get_track(&app.state, TRACK_ID)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(std::path::Path::new(&track.file_path), destination);
        }
    }
}

#[tokio::test]
async fn deletion_waits_for_a_track_edit_and_uses_its_published_path() {
    let app = TestApp::with_scanned_root().await;
    let original = app.state.music_dir.join("original.mp3");
    let renamed = app.state.music_dir.join("renamed.mp3");
    fs::write(&original, b"original audio").unwrap();
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        original.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    let guard = app.state.mutation_lock(format!("track:{TRACK_ID}")).await;
    let uri = format!("/api/v1/tracks/{TRACK_ID}");
    let deletion = app.request(Method::DELETE, &uri, Body::empty());
    tokio::pin!(deletion);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut deletion)
            .await
            .is_err(),
        "deletion must not run while an edit owns the track"
    );
    fs::rename(&original, &renamed).unwrap();
    app.state
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE track SET file_path = ?1 WHERE id = ?2",
            params![renamed.to_str().unwrap(), TRACK_ID],
        )
        .unwrap();
    drop(guard);

    let response = deletion.await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert!(!original.exists());
    assert!(!renamed.exists());
    assert!(
        mus_backend::db::get_track(&app.state, TRACK_ID)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn deleting_a_track_whose_id_changes_during_an_edit_returns_not_found() {
    let app = TestApp::with_scanned_root().await;
    let path = app.state.music_dir.join("song.wav");
    write_silent_wav(&path);
    app.insert_track(
        TRACK_ID,
        "Song",
        "Artist",
        path.to_str().unwrap(),
        false,
        "COMPLETE",
    );
    let mut events = app.state.events.subscribe();
    let guard = app.state.mutation_lock(format!("track:{TRACK_ID}")).await;
    let uri = format!("/api/v1/tracks/{TRACK_ID}");
    let edit = app
        .json(
            Method::PATCH,
            &uri,
            json!({"remove_section": {"start_seconds": 0.25, "end_seconds": 0.75}}),
        )
        .await;
    assert_eq!(body_json(edit).await["status"], "queued");
    tokio::task::yield_now().await;
    let deletion = app.request(Method::DELETE, &uri, Body::empty());
    tokio::pin!(deletion);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut deletion)
            .await
            .is_err()
    );
    drop(guard);

    let response = tokio::time::timeout(std::time::Duration::from_secs(10), deletion)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        body_json(response).await["detail"],
        "Track not found; refresh and try again"
    );
    let event = tokio::time::timeout(std::time::Duration::from_secs(10), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.action_key.as_deref(), Some("track_updated"));
    let payload = event.action_payload.unwrap();
    let new_id = payload["id"].as_str().unwrap();
    assert_ne!(new_id, TRACK_ID);
    assert!(path.exists());
    let retry = app
        .request(
            Method::DELETE,
            &format!("/api/v1/tracks/{new_id}"),
            Body::empty(),
        )
        .await;
    assert_eq!(retry.status(), StatusCode::ACCEPTED);
    assert!(!path.exists());
}

#[tokio::test]
async fn player_state_rejects_invalid_playback_values_without_changing_saved_state() {
    let app = TestApp::new();
    let uri = "/api/v1/player/state";
    let saved = body_json(app.request(Method::GET, uri, Body::empty()).await).await;
    for (field, value) in [
        ("volume_level", json!(-0.1)),
        ("volume_level", json!(1.1)),
        ("volume_level", json!(1e100)),
        ("progress_seconds", json!(-1)),
    ] {
        let mut invalid = saved.clone();
        invalid[field] = value;
        let response = app.json(Method::POST, uri, invalid).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{field}");
        assert_eq!(
            body_json(app.request(Method::GET, uri, Body::empty()).await).await,
            saved,
        );
    }
}

#[tokio::test]
async fn player_state_contract() {
    let app = TestApp::new();
    let default_state = app
        .request(Method::GET, "/api/v1/player/state", Body::empty())
        .await;
    assert_eq!(default_state.status(), StatusCode::OK);
    assert_eq!(
        body_json(default_state).await,
        json!({
            "current_track_id": null,
            "progress_seconds": 0.0,
            "volume_level": 1.0,
            "is_muted": false,
            "is_playing": false,
            "is_shuffle": false,
            "is_repeat": false
        })
    );

    let payload = json!({
        "current_track_id": TRACK_ID,
        "progress_seconds": 45.5,
        "volume_level": 0.7,
        "is_muted": true,
        "is_playing": true,
        "is_shuffle": false,
        "is_repeat": true
    });
    let saved = app
        .json(Method::POST, "/api/v1/player/state", payload.clone())
        .await;
    assert_eq!(saved.status(), StatusCode::OK);
    assert_eq!(body_json(saved).await, payload);

    let loaded = app
        .request(Method::GET, "/api/v1/player/state", Body::empty())
        .await;
    assert_eq!(loaded.status(), StatusCode::OK);
    assert_eq!(body_json(loaded).await, payload);

    let updated_payload = json!({
        "current_track_id": OTHER_TRACK_ID,
        "progress_seconds": 12.25,
        "volume_level": 0.4,
        "is_muted": false,
        "is_playing": false,
        "is_shuffle": true,
        "is_repeat": false
    });
    let updated = app
        .json(
            Method::POST,
            "/api/v1/player/state",
            updated_payload.clone(),
        )
        .await;
    assert_eq!(updated.status(), StatusCode::OK);

    let loaded_updated = app
        .request(Method::GET, "/api/v1/player/state", Body::empty())
        .await;
    assert_eq!(loaded_updated.status(), StatusCode::OK);
    assert_eq!(body_json(loaded_updated).await, updated_payload);

    let row_count: i64 = app
        .state
        .db
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM playerstate", [], |row| row.get(0))
        .unwrap();
    assert_eq!(row_count, 1);
}

#[tokio::test]
async fn system_contract() {
    let app = TestApp::new();
    let permissions = app
        .request(Method::GET, "/api/v1/system/permissions", Body::empty())
        .await;
    assert_eq!(permissions.status(), StatusCode::OK);
    assert_eq!(
        body_json(permissions).await,
        json!({"can_write_music_files": true})
    );

    let info = app
        .request(Method::GET, "/api/v1/system/info", Body::empty())
        .await;
    assert_eq!(info.status(), StatusCode::OK);
    let body = body_json(info).await;
    assert_eq!(body["app_date"], "2026-05-17");
    assert_eq!(body["commit_sha"], "test-sha");
    assert_eq!(body["yt_dlp_version"], "test-version");
}

#[tokio::test]
async fn downloads_contract() {
    let app = TestApp::new();
    let permit = app.state.download_lock.try_acquire().unwrap();
    let confirm_locked = app
        .json(
            Method::POST,
            "/api/v1/downloads/confirm",
            json!({"url": "https://example.com/video", "title": "Song", "artist": "Artist"}),
        )
        .await;
    assert_eq!(confirm_locked.status(), StatusCode::TOO_MANY_REQUESTS);
    drop(permit);

    let duplicate_download_path = app.state.music_dir.join("Artist - Existing.mp3");
    fs::write(&duplicate_download_path, b"existing").unwrap();
    let duplicate_download = app
        .json(
            Method::POST,
            "/api/v1/downloads/confirm",
            json!({"url": "https://example.com/video", "title": "Existing", "artist": "Artist"}),
        )
        .await;
    assert_eq!(duplicate_download.status(), StatusCode::CONFLICT);
    assert_eq!(
        body_json(duplicate_download).await,
        json!({"detail": "A file with this name already exists"})
    );

    let invalid_metadata = app
        .json(Method::POST, "/api/v1/downloads/metadata", json!({}))
        .await;
    assert_eq!(invalid_metadata.status(), StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn rename_cannot_take_a_missing_tracks_registered_path() {
    let app = TestApp::new();
    let original = app.state.music_dir.join("original.wav");
    let destination = app.state.music_dir.join("Artist - Taken.wav");
    write_silent_wav(&original);
    write_silent_wav(&destination);
    let mut bytes = fs::read(&destination).unwrap();
    bytes[45] = 64;
    fs::write(&destination, bytes).unwrap();
    mus_backend::scanner::scan_music_dir(app.state.clone())
        .await
        .unwrap();
    let id = mus_backend::files::file_content_hash(&original).unwrap();
    fs::remove_file(&destination).unwrap();
    let response = app
        .json(
            Method::PATCH,
            &format!("/api/v1/tracks/{id}"),
            json!({"title": "Taken", "artist": "Artist", "rename_file": true}),
        )
        .await;
    app.state.jobs.close();
    app.state.jobs.wait().await;
    assert!(!destination.exists());
    assert_eq!(
        mus_backend::files::file_content_hash(&original).unwrap(),
        id
    );
    assert_eq!(response.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn requeue_updates_the_existing_row_after_audio_repair() {
    let app = TestApp::with_scanned_root().await;
    let path = app.state.music_dir.join("repaired.wav");
    fs::write(&path, b"broken audio").unwrap();
    let id = mus_backend::files::file_content_hash(&path).unwrap();
    app.insert_track(
        &id,
        "Song",
        "Artist",
        path.to_str().unwrap(),
        false,
        "ERROR",
    );
    app.set_tags(&id, &["ost"]);
    write_silent_wav(&path);
    let mut events = app.state.events.subscribe();
    let response = app
        .request(
            Method::POST,
            &format!("/api/v1/errors/tracks/{id}/requeue"),
            Body::empty(),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let tracks = mus_backend::db::list_tracks(&app.state).await.unwrap();
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0].processing_status, "COMPLETE");
    assert_eq!(
        tracks[0].id,
        mus_backend::files::file_content_hash(&path).unwrap()
    );
    assert_eq!(tracks[0].tags[0].name, "ost");
    let event = events.try_recv().unwrap();
    assert_eq!(event.action_key.as_deref(), Some("track_updated"));
    assert_eq!(event.action_payload.unwrap()["previous_id"], id);
}

#[tokio::test]
async fn events_and_errors_contract() {
    let app = TestApp::new();
    let sse = app
        .request(Method::GET, "/api/v1/events/track-updates", Body::empty())
        .await;
    assert_eq!(sse.status(), StatusCode::OK);
    assert_eq!(sse.headers()[header::CONTENT_TYPE], "text/event-stream");

    let event = json!({
        "message_to_show": "Песня\nupdated",
        "message_level": "info",
        "action_key": "track_updated",
        "action_payload": {"id": TRACK_ID, "title": "Песня"}
    });
    app.state
        .events
        .send(serde_json::from_value::<MusEvent>(event.clone()).unwrap())
        .unwrap();
    let mut stream = sse.into_body().into_data_stream();
    let chunk = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        futures_util::StreamExt::next(&mut stream),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    let text = std::str::from_utf8(&chunk).unwrap();
    let data = text.strip_prefix("data: ").unwrap().trim_end();
    assert_eq!(serde_json::from_str::<Value>(data).unwrap(), event);

    let file_path = app.state.music_dir.join("errored.mp3");
    fs::write(&file_path, b"audio").unwrap();
    app.insert_track(
        TRACK_ID,
        "Bad",
        "Artist",
        file_path.to_str().unwrap(),
        false,
        "ERROR",
    );
    let errors = app
        .request(Method::GET, "/api/v1/errors/tracks", Body::empty())
        .await;
    assert_eq!(errors.status(), StatusCode::OK);
    let body = body_json(errors).await;
    assert_eq!(body.as_array().unwrap().len(), 1);
    assert_eq!(body[0]["title"], "Bad");

    let requeue_missing = app
        .request(
            Method::POST,
            &format!("/api/v1/errors/tracks/{MISSING_TRACK_ID}/requeue"),
            Body::empty(),
        )
        .await;
    assert_eq!(requeue_missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        body_json(requeue_missing).await,
        json!({"detail": "Track not found"})
    );
}
