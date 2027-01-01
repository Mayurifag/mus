use super::*;
use crate::media::ProbeProgram;
use rusqlite::{Connection, params};

#[cfg(unix)]
#[tokio::test]
async fn discovery_follows_directory_links_without_revisiting_cycles() {
    use std::os::unix::fs::symlink;

    let directory = tempfile::TempDir::new().unwrap();
    let music = directory.path().join("music");
    let album = directory.path().join("album");
    fs::create_dir(&music).unwrap();
    fs::create_dir(&album).unwrap();
    fs::write(album.join("song.mp3"), b"audio").unwrap();
    symlink(&album, music.join("linked-album")).unwrap();
    symlink(&music, album.join("back-to-music")).unwrap();
    symlink("/dev/null", music.join("not-a-file.mp3")).unwrap();
    let paths: Vec<_> = audio_paths_in_dir(&music)
        .map_ok(|(path, _)| path)
        .try_collect()
        .await
        .unwrap();
    assert_eq!(paths, [music.join("linked-album/song.mp3")]);
}

#[tokio::test]
async fn unchanged_tracks_do_not_start_ffprobe_on_each_scan() {
    let (directory, state, old_id) = state_with_track(Path::new("Artist - Song.mp3")).await;
    let path = state.music_dir.join("Artist - Song.mp3");
    fs::write(&path, b"audio fixture").unwrap();
    let id = file_content_hash(&path).unwrap();
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE track SET id = ?1 WHERE id = ?2",
            params![id, old_id],
        )
        .unwrap();
    let signature = file_signature(&fs::metadata(&path).unwrap());
    let copy = state.music_dir.join("copy.mp3");
    fs::copy(&path, &copy).unwrap();
    let _probe = ProbeProgram::use_program(directory.path().join("must-not-start-ffprobe"));
    for paths in [None, Some(vec![path.clone(), copy])] {
        db::save_track_fingerprint(&state, &id, None, "stale")
            .await
            .unwrap();
        for _ in 0..2 {
            match &paths {
                Some(paths) => sync_changed_paths(state.clone(), paths.clone())
                    .await
                    .unwrap(),
                None => scan_music_dir(state.clone()).await.unwrap(),
            }
            assert_eq!(
                db::get_track(&state, &id)
                    .await
                    .unwrap()
                    .unwrap()
                    .file_signature
                    .as_deref(),
                Some(signature.as_str())
            );
        }
    }
}

async fn assert_probe_failure_preserves_track(state: &AppState, id: &str) -> Vec<anyhow::Error> {
    let track = db::get_track(state, id).await.unwrap().unwrap();
    let path = PathBuf::from(&track.file_path);
    fs::write(&path, b"audio fixture").unwrap();
    assert!(
        db::set_download_tags(state, id, &path, &["ost".into()])
            .await
            .unwrap()
    );
    let cover = state.covers_dir.join(format!("{id}_small.webp"));
    fs::write(&cover, b"cached cover").unwrap();
    let mut events = state.events.subscribe();
    let mut errors = Vec::new();

    // Cover full scans, changed files, and changed-directory traversal.
    for changed in [None, Some(path.clone()), Some(state.music_dir.clone())] {
        let result = match changed {
            Some(path) => sync_changed_paths(state.clone(), vec![path]).await,
            None => scan_music_dir(state.clone()).await,
        };
        assert!(
            db::get_track(state, id).await.unwrap().is_some(),
            "probe failure deleted the library record"
        );
        assert!(
            events.try_recv().is_err(),
            "probe failure broadcast a library change"
        );
        assert_eq!(fs::read(&path).unwrap(), b"audio fixture");
        assert_eq!(fs::read(&cover).unwrap(), b"cached cover");
        let track = db::get_track(state, id).await.unwrap().unwrap();
        assert_eq!(track.tags[0].name, "ost");
        assert!(db::track_tags_finalized(state, id).await.unwrap());
        errors.push(result.unwrap_err());
    }
    errors
}

#[tokio::test]
async fn missing_ffprobe_preserves_records_and_reports_the_start_error() {
    let (directory, state, id) = state_with_track(Path::new("Song.mp3")).await;
    let _probe = ProbeProgram::use_program(directory.path().join("missing-ffprobe"));
    for error in assert_probe_failure_preserves_track(&state, &id).await {
        assert_eq!(
            error.downcast_ref::<std::io::Error>().unwrap().kind(),
            std::io::ErrorKind::NotFound
        );
    }
}

#[cfg(unix)]
#[tokio::test(start_paused = true)]
async fn stalled_ffprobe_preserves_records_and_reports_the_timeout() {
    let (directory, state, id) = state_with_track(Path::new("Song.mp3")).await;
    let _probe = fake_probe(directory.path(), "exec /bin/sleep 60");
    for error in assert_probe_failure_preserves_track(&state, &id).await {
        assert!(error.is::<tokio::time::error::Elapsed>());
    }
}

#[cfg(unix)]
fn fake_probe(directory: &Path, script: &str) -> ProbeProgram {
    use std::os::unix::fs::PermissionsExt;

    let program = directory.join("ffprobe");
    fs::write(&program, format!("#!/bin/sh\n{script}\n")).unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    ProbeProgram::use_program(program)
}

#[cfg(unix)]
#[tokio::test]
async fn watcher_does_not_mistake_overlapping_paths_for_a_second_copy() {
    use id3::{Tag, TagLike, Version};

    let (directory, state, _) = state_with_track(Path::new("Song.mp3")).await;
    let path = state.music_dir.join("Song.mp3");
    fs::write(&path, b"replacement audio").unwrap();
    let mut tag = Tag::new();
    tag.set_title("Song");
    tag.write_to_path(&path, Version::Id3v24).unwrap();
    let _probe = fake_probe(directory.path(), r#"printf '%s' '{"format":{}}'"#);
    sync_changed_paths(state.clone(), vec![path.clone(), state.music_dir.clone()])
        .await
        .unwrap();
    assert_eq!(
        Tag::read_from_path(&path).unwrap().version(),
        Version::Id3v23
    );
    let id = file_content_hash(&path).unwrap();
    assert!(db::get_track(&state, &id).await.unwrap().is_some());
}

#[cfg(unix)]
#[tokio::test]
async fn replacement_during_probe_keeps_its_name_and_the_registered_track_until_rescan() {
    let (directory, state, id) = state_with_track(Path::new("Song.wav")).await;
    let path = state.music_dir.join("Song.wav");
    fs::write(&path, b"before probe").unwrap();
    let mut events = state.events.subscribe();
    let _probe = fake_probe(
        directory.path(),
        r#"for path do :; done
printf 'replacement audio' > "$path"
printf '%s' '{"format":{"tags":{"title":"Before","artist":"Artist"}}}'"#,
    );
    scan_music_dir(state.clone()).await.unwrap();
    assert!(
        path.is_file(),
        "renamed the replacement using stale metadata"
    );
    assert!(db::get_track(&state, &id).await.unwrap().is_some());
    assert!(events.try_recv().is_err());

    let _probe = fake_probe(
        directory.path(),
        r#"for path do :; done
printf 'complete replacement' > "$path"
exit 1"#,
    );
    scan_music_dir(state.clone()).await.unwrap();
    assert!(db::get_track(&state, &id).await.unwrap().is_some());
    assert!(events.try_recv().is_err());

    let _probe = fake_probe(directory.path(), r#"printf '%s' '{"format":{}}'"#);
    scan_music_dir(state.clone()).await.unwrap();
    let replacement = file_content_hash(&path).unwrap();
    assert!(db::get_track(&state, &replacement).await.unwrap().is_some());
    assert!(db::get_track(&state, &id).await.unwrap().is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn transient_duplicate_during_probe_does_not_discard_categories() {
    let directory = tempfile::TempDir::new().unwrap();
    let state = crate::test_support::test_state(
        directory.path().to_path_buf(),
        Connection::open_in_memory().unwrap(),
    );
    let song = state.music_dir.join("Song.flac");
    let other = state.music_dir.join("Other.flac");
    fs::write(&song, b"original").unwrap();
    fs::write(&other, b"other").unwrap();
    let _probe = fake_probe(directory.path(), r#"printf '%s' '{"format":{}}'"#);
    scan_music_dir(state.clone()).await.unwrap();
    let id = file_content_hash(&song).unwrap();
    assert!(
        db::set_download_tags(&state, &id, &song, &["ost".into()])
            .await
            .unwrap()
    );
    fs::copy(&other, &song).unwrap();
    let mut events = state.events.subscribe();
    let _probe = fake_probe(
        directory.path(),
        r#"for path do :; done
printf 'original' > "$path"
printf '%s' '{"format":{}}'"#,
    );
    scan_music_dir(state.clone()).await.unwrap();
    assert_eq!(file_content_hash(&song).unwrap(), id);
    assert!(events.try_recv().is_err());
    let _probe = fake_probe(directory.path(), r#"printf '%s' '{"format":{}}'"#);
    scan_music_dir(state.clone()).await.unwrap();
    let track = db::get_track(&state, &id).await.unwrap().unwrap();
    assert_eq!(track.tags.first().map(|tag| tag.name.as_str()), Some("ost"));
    assert!(events.try_recv().is_err());

    fs::copy(&other, &song).unwrap();
    scan_music_dir(state.clone()).await.unwrap();
    assert!(db::get_track(&state, &id).await.unwrap().is_none());
    assert_eq!(
        events.try_recv().unwrap().action_key.as_deref(),
        Some("track_deleted")
    );
    assert!(song.is_file() && other.is_file());
}

#[cfg(unix)]
#[tokio::test]
async fn malformed_ffprobe_output_preserves_records_and_reports_the_parse_error() {
    let (directory, state, id) = state_with_track(Path::new("Song.mp3")).await;
    let _probe = fake_probe(directory.path(), "printf '%s' 'not json'");
    for error in assert_probe_failure_preserves_track(&state, &id).await {
        assert!(error.is::<serde_json::Error>());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn abnormal_ffprobe_exit_preserves_records_and_reports_the_failure() {
    let (directory, state, id) = state_with_track(Path::new("Song.mp3")).await;
    let _probe = fake_probe(directory.path(), "echo 'probe runtime failed' >&2; exit 2");
    for error in assert_probe_failure_preserves_track(&state, &id).await {
        assert!(format!("{error:#}").contains("probe runtime failed"));
    }
}

async fn state_with_track(path: &Path) -> (tempfile::TempDir, AppState, String) {
    let directory = tempfile::TempDir::new().unwrap();
    let state = crate::test_support::test_state(
        directory.path().to_path_buf(),
        Connection::open_in_memory().unwrap(),
    );
    checked_music_root(&state).await.unwrap();
    let id = "a".repeat(64);
    let file_path = state.music_dir.join(path);
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO track (id, title, artist, duration, file_path, added_at, updated_at)
         VALUES (?1, 'Song', 'Artist', 1, ?2, 1, 1)",
            params![id, file_path.to_string_lossy()],
        )
        .unwrap();
    (directory, state, id)
}

#[tokio::test]
async fn normalizing_a_discovered_track_preserves_categories_set_after_discovery() {
    let (_directory, state, id) = state_with_track(Path::new("Artist  - Song.wav")).await;
    let path = state.music_dir.join("Artist  - Song.wav");
    fs::write(&path, b"test audio for a rename without a tag rewrite").unwrap();
    let discovered = db::scan_tracks(&state, None).await.unwrap().remove(0);
    assert!(
        db::set_download_tags(&state, &id, &path, &["cover".into()])
            .await
            .unwrap()
    );

    let (track, _) = normalize_existing_track(&state, &discovered, &path)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(track.filename, "Artist - Song.wav");
    assert_eq!(track.tags[0].name, "cover");
    assert!(db::track_tags_finalized(&state, &track.id).await.unwrap());
}

#[tokio::test]
async fn watcher_rechecks_the_destination_after_waiting_for_a_move() {
    let (_directory, state, placeholder_id) = state_with_track(Path::new("First.wav")).await;
    let first = state.music_dir.join("First.wav");
    let second = state.music_dir.join("Second.wav");
    fs::write(&first, b"first").unwrap();
    let id = file_content_hash(&first).unwrap();
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE track SET id = ?1 WHERE id = ?2",
            params![id, placeholder_id],
        )
        .unwrap();
    fs::copy(&first, &second).unwrap();
    fs::remove_file(&first).unwrap();
    let mtime = fs::metadata(&second).unwrap().modified().unwrap();
    let key = format!("track:{id}");
    let guard = state.mutation_lock(key.clone()).await;
    let scan = tokio::spawn(sync_changed_paths(state.clone(), vec![second.clone()]));
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while state.mutation_locks.lock().await[&key].strong_count() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let replacement = state.data_dir.join("replacement.wav");
    fs::write(&replacement, b"other").unwrap();
    fs::set_times(&replacement, fs::FileTimes::new().set_modified(mtime)).unwrap();
    fs::rename(replacement, &second).unwrap();
    drop(guard);
    scan.await.unwrap().unwrap();

    let track = db::get_track(&state, &id).await.unwrap().unwrap();
    assert_eq!(track.file_path, first.to_string_lossy());
}

#[tokio::test]
async fn one_watcher_path_reconciles_both_sides_of_a_swap() {
    let (_directory, state, placeholder_id) = state_with_track(Path::new("First.wav")).await;
    let first = state.music_dir.join("First.wav");
    let second = state.music_dir.join("album").join("Second.wav");
    fs::create_dir(second.parent().unwrap()).unwrap();
    fs::write(&first, b"first registered audio").unwrap();
    fs::write(&second, b"second registered audio").unwrap();
    let first_id = file_content_hash(&first).unwrap();
    let second_id = file_content_hash(&second).unwrap();
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE track SET id = ?1 WHERE id = ?2",
            params![first_id, placeholder_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO track (id,title,artist,duration,file_path,added_at) VALUES (?1,'Second','Artist',1,?2,1)",
            params![second_id, second.to_string_lossy()],
        ).unwrap();
    }
    let parked = state.data_dir.join("parked.wav");
    fs::rename(&first, &parked).unwrap();
    fs::rename(&second, &first).unwrap();
    fs::rename(&parked, &second).unwrap();

    sync_changed_paths(state.clone(), vec![first.clone()])
        .await
        .unwrap();

    assert_eq!(
        db::get_track(&state, &first_id)
            .await
            .unwrap()
            .unwrap()
            .file_path,
        second.to_string_lossy()
    );
    assert_eq!(
        db::get_track(&state, &second_id)
            .await
            .unwrap()
            .unwrap()
            .file_path,
        first.to_string_lossy()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn watcher_resolves_the_whole_move_chain_before_registering_replacement_audio() {
    let (_directory, state, placeholder_id) = state_with_track(Path::new("z.flac")).await;
    let paths = ["z.flac", "a.flac", "b.flac"].map(|name| state.music_dir.join(name));
    let ids = std::array::from_fn::<_, 3, _>(|i| {
        fs::write(&paths[i], [u8::try_from(i).unwrap()]).unwrap();
        file_content_hash(&paths[i]).unwrap()
    });
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE track SET id = ?1 WHERE id = ?2",
            params![ids[0], placeholder_id],
        )
        .unwrap();
        for (path, id) in paths.iter().zip(&ids).skip(1) {
            conn.execute(
                "INSERT INTO track (id,title,artist,duration,file_path,added_at) VALUES (?1,'Song','Artist',1,?2,1)",
                params![id, path.to_string_lossy()],
            ).unwrap();
        }
    }
    fs::remove_file(&paths[0]).unwrap();
    fs::rename(&paths[1], &paths[0]).unwrap();
    fs::rename(&paths[2], &paths[1]).unwrap();
    fs::write(&paths[2], [3]).unwrap();
    let new_id = file_content_hash(&paths[2]).unwrap();
    let _probe = fake_probe(
        state.data_dir.as_path(),
        "printf '%s' '{\"format\":{\"duration\":\"1\"}}'",
    );

    // Filename order puts the middle of the move chain before its start.
    sync_changed_paths(state.clone(), paths.to_vec())
        .await
        .unwrap();

    assert!(db::get_track(&state, &ids[0]).await.unwrap().is_none());
    for (path, id) in paths.iter().zip([&ids[1], &ids[2], &new_id]) {
        let track = db::get_track(&state, id)
            .await
            .unwrap()
            .unwrap_or_else(|| panic!("missing track {id} for {}", path.display()));
        assert_eq!(track.file_path, path.to_string_lossy());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn ambiguous_moves_do_not_block_an_unrelated_edit() {
    let (_directory, state, displaced) = state_with_track(Path::new("a.flac")).await;
    let paths = ["a.flac", "b.flac", "c.flac", "d.flac"].map(|name| state.music_dir.join(name));
    fs::write(&paths[0], [1]).unwrap();
    fs::write(&paths[1], [2]).unwrap();
    fs::write(&paths[2], [2]).unwrap();
    fs::write(&paths[3], [3]).unwrap();
    let [moved, copied, unrelated] =
        [0, 2, 3].map(|index| file_content_hash(&paths[index]).unwrap());
    {
        let conn = state.db.lock().unwrap();
        for (path, id) in paths.iter().skip(1).zip([&moved, &copied, &unrelated]) {
            conn.execute(
                "INSERT INTO track (id,title,artist,duration,file_path,added_at) VALUES (?1,'Song','Artist',1,?2,1)",
                params![id, path.to_string_lossy()],
            ).unwrap();
        }
    }
    fs::write(&paths[3], [4]).unwrap();
    let edited = file_content_hash(&paths[3]).unwrap();
    let _probe = fake_probe(
        state.data_dir.as_path(),
        "printf '%s' '{\"format\":{\"duration\":\"1\"}}'",
    );

    sync_changed_paths(state.clone(), paths.to_vec())
        .await
        .unwrap();

    for (path, id) in paths.iter().zip([displaced, moved, copied, edited]) {
        let track = db::get_track(&state, &id).await.unwrap().unwrap();
        assert_eq!(track.file_path, path.to_string_lossy());
    }
    assert!(db::get_track(&state, &unrelated).await.unwrap().is_none());
}

#[cfg(windows)]
#[tokio::test]
async fn watcher_finds_the_moved_original_when_only_the_copy_is_reported() {
    let (_directory, state, placeholder_id) = state_with_track(Path::new("Old.flac")).await;
    let original = state.music_dir.join("Old.flac");
    let copy = state.music_dir.join("A copy.flac");
    let moved = state.music_dir.join("Z moved.flac");
    let target = state.music_dir.join("Artist - Song.flac");
    fs::write(&original, b"first").unwrap();
    let id = file_content_hash(&original).unwrap();
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE track SET id = ?1 WHERE id = ?2",
            params![id, placeholder_id],
        )
        .unwrap();
    scan_music_dir(state.clone()).await.unwrap();
    fs::copy(&original, &copy).unwrap();
    fs::rename(&original, &moved).unwrap();

    sync_changed_paths(state.clone(), vec![copy.clone()])
        .await
        .unwrap();

    let track = db::get_track(&state, &id).await.unwrap().unwrap();
    assert_eq!(track.file_path, target.to_string_lossy());
    assert_eq!(fs::read(target).unwrap(), b"first");
    assert_eq!(fs::read(copy).unwrap(), b"first");
    assert!(!moved.exists());
}

#[tokio::test]
async fn watcher_preserves_categories_when_an_unchanged_copy_survives() {
    let (_directory, state, placeholder_id) = state_with_track(Path::new("Song.flac")).await;
    let original = state.music_dir.join("Song.flac");
    let copy = state.music_dir.join("Copy.flac");
    fs::write(&original, b"registered audio").unwrap();
    let id = file_content_hash(&original).unwrap();
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE track SET id = ?1 WHERE id = ?2",
            params![id, placeholder_id],
        )
        .unwrap();
    assert!(
        db::set_download_tags(&state, &id, &original, &["ost".into()])
            .await
            .unwrap()
    );
    fs::copy(&original, &copy).unwrap();
    scan_music_dir(state.clone()).await.unwrap();
    let mut events = state.events.subscribe();
    fs::remove_file(&original).unwrap();
    sync_changed_paths(state.clone(), vec![original])
        .await
        .unwrap();
    let track = db::get_track(&state, &id).await.unwrap().unwrap();
    assert_eq!(track.file_path, copy.to_string_lossy());
    assert_eq!(track.tags[0].name, "ost");
    assert_eq!(
        events.try_recv().unwrap().action_key.as_deref(),
        Some("track_updated")
    );
    assert!(events.try_recv().is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn replacing_one_copy_keeps_categories_and_playback_on_the_surviving_audio() {
    for (full_scan, registered_destination) in [(false, false), (true, false), (false, true)] {
        let directory = tempfile::TempDir::new().unwrap();
        let state = crate::test_support::test_state(
            directory.path().to_path_buf(),
            Connection::open_in_memory().unwrap(),
        );
        let _probe = fake_probe(directory.path(), r#"printf '%s' '{"format":{}}'"#);
        let original = state.music_dir.join("Original.flac");
        let copy = state.music_dir.join("album/Copy.flac");
        fs::create_dir(copy.parent().unwrap()).unwrap();
        fs::write(&original, b"registered audio").unwrap();
        if registered_destination {
            fs::write(&copy, b"displaced audio").unwrap();
        }
        scan_music_dir(state.clone()).await.unwrap();
        let id = file_content_hash(&original).unwrap();
        assert!(
            db::set_download_tags(&state, &id, &original, &["ost".into()])
                .await
                .unwrap()
        );
        db::save_player_state(
            &state,
            &crate::models::PlayerState {
                current_track_id: Some(id.clone()),
                progress_seconds: 7.5,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        if !registered_destination {
            fs::copy(&original, &copy).unwrap();
            scan_music_dir(state.clone()).await.unwrap();
        }
        let mut events = state.events.subscribe();
        if registered_destination {
            fs::copy(&original, &copy).unwrap();
        }
        fs::write(&original, b"new audio").unwrap();
        let replacement = file_content_hash(&original).unwrap();
        if full_scan {
            scan_music_dir(state.clone()).await.unwrap();
        } else {
            sync_changed_paths(state.clone(), vec![original.clone()])
                .await
                .unwrap();
        }

        let survivor = db::get_track(&state, &id).await.unwrap().unwrap();
        assert_eq!(survivor.file_path, copy.to_string_lossy());
        assert_eq!(survivor.tags[0].name, "ost");
        assert!(db::track_tags_finalized(&state, &id).await.unwrap());
        let added = db::get_track(&state, &replacement).await.unwrap().unwrap();
        assert_eq!(added.file_path, original.to_string_lossy());
        assert!(added.tags.is_empty());
        assert!(
            !db::track_tags_finalized(&state, &replacement)
                .await
                .unwrap()
        );
        let player = db::load_player_state(&state).await.unwrap();
        assert_eq!(player.current_track_id.as_ref(), Some(&id));
        assert_eq!(player.progress_seconds, 7.5);
        if registered_destination {
            assert_eq!(
                events.try_recv().unwrap().action_key.as_deref(),
                Some("track_deleted")
            );
        }
        for (action, expected_id) in [("track_updated", id), ("track_added", replacement)] {
            let event = events.try_recv().unwrap();
            assert_eq!(event.action_key.as_deref(), Some(action));
            assert_eq!(event.action_payload.unwrap()["id"], expected_id);
        }
        assert!(events.try_recv().is_err());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn relocation_races_defer_the_move_without_losing_an_unrelated_import() {
    enum Race {
        DestinationChanged,
        SourceReturned,
        ReplacementVanished,
    }
    for race in [
        Race::DestinationChanged,
        Race::SourceReturned,
        Race::ReplacementVanished,
    ] {
        let directory = tempfile::TempDir::new().unwrap();
        let state = crate::test_support::test_state(
            directory.path().to_path_buf(),
            Connection::open_in_memory().unwrap(),
        );
        let _probe = fake_probe(directory.path(), r#"printf '%s' '{"format":{}}'"#);
        let source = state.music_dir.join("source.flac");
        let destination = state.music_dir.join("destination.flac");
        let unrelated = state.music_dir.join("unrelated.flac");
        fs::write(&source, b"registered audio").unwrap();
        scan_music_dir(state.clone()).await.unwrap();
        let id = file_content_hash(&source).unwrap();
        fs::copy(&source, &destination).unwrap();
        if matches!(race, Race::ReplacementVanished) {
            fs::write(&source, b"replacement").unwrap();
        } else {
            fs::remove_file(&source).unwrap();
        }
        fs::write(&unrelated, b"unrelated import").unwrap();
        let imported = file_content_hash(&unrelated).unwrap();
        let mut events = state.events.subscribe();
        let key = format!("track:{id}");
        let guard = state.mutation_lock(key.clone()).await;
        let scan = scan_music_dir(state.clone());
        let change = async {
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while state.mutation_locks.lock().await[&key].strong_count() < 2 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            match race {
                Race::DestinationChanged => fs::write(&destination, b"other").unwrap(),
                Race::SourceReturned => {
                    fs::copy(&destination, &source).unwrap();
                }
                Race::ReplacementVanished => fs::remove_file(&source).unwrap(),
            }
            drop(guard);
        };
        let (result, ()) = tokio::join!(scan, change);
        result.unwrap();

        let track = db::get_track(&state, &id).await.unwrap().unwrap();
        assert_eq!(track.file_path, source.to_string_lossy());
        assert!(db::get_track(&state, &imported).await.unwrap().is_some());
        let event = events.try_recv().unwrap();
        assert_eq!(event.action_key.as_deref(), Some("track_added"));
        assert_eq!(event.action_payload.unwrap()["id"], imported);
        assert!(events.try_recv().is_err());
    }
}

#[tokio::test]
async fn removed_directory_removes_only_its_registered_tracks() {
    let (_directory, state, id) = state_with_track(Path::new("removed/Artist - Song.mp3")).await;
    let unrelated_id = "b".repeat(64);
    let unrelated_path = state.music_dir.join("removed-elsewhere/Song.mp3");
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO track (id, title, artist, duration, file_path, added_at, updated_at)
         VALUES (?1, 'Other', 'Artist', 1, ?2, 1, 1)",
            params![unrelated_id, unrelated_path.to_string_lossy()],
        )
        .unwrap();
    let mut events = state.events.subscribe();
    let removed = state.music_dir.join("removed");
    fs::create_dir(&removed).unwrap();
    let song = removed.join("Artist - Song.mp3");
    fs::write(&song, b"registered audio").unwrap();
    fs::remove_file(song).unwrap();
    fs::remove_dir(&removed).unwrap();

    sync_changed_paths(state.clone(), vec![removed])
        .await
        .unwrap();

    assert!(db::get_track(&state, &id).await.unwrap().is_none());
    assert!(
        db::get_track(&state, &unrelated_id)
            .await
            .unwrap()
            .is_some()
    );
    let event = events.try_recv().unwrap();
    assert_eq!(event.action_key.as_deref(), Some("track_deleted"));
    assert_eq!(event.action_payload.unwrap()["id"], id);
    assert!(events.try_recv().is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn empty_replacement_root_preserves_tracks_until_the_library_returns() {
    let directory = tempfile::TempDir::new().unwrap();
    let data = directory.path();
    let open = || {
        crate::test_support::test_state(
            data.to_path_buf(),
            Connection::open(data.join("library.db")).unwrap(),
        )
    };
    let state = open();
    let song = state.music_dir.join("Song.flac");
    let _probe = fake_probe(data, r#"printf '%s' '{"format":{}}'"#);
    fs::write(&song, b"registered audio").unwrap();
    scan_music_dir(state.clone()).await.unwrap();
    let id = file_content_hash(&song).unwrap();
    assert!(
        db::set_download_tags(&state, &id, &song, &["ost".into()])
            .await
            .unwrap()
    );
    let offline = data.join("offline");
    fs::rename(&state.music_dir, &offline).unwrap();
    fs::create_dir(&state.music_dir).unwrap();
    assert!(
        sync_changed_paths(state.clone(), vec![song.clone()])
            .await
            .is_err()
    );
    drop(state);
    let state = open();
    assert!(scan_music_dir(state.clone()).await.is_err());
    fs::write(&song, b"unrelated recording").unwrap();
    assert!(scan_music_dir(state.clone()).await.is_err());
    assert!(
        sync_changed_paths(state.clone(), vec![song.clone()])
            .await
            .is_err()
    );
    fs::remove_file(&song).unwrap();
    assert_eq!(
        db::get_track(&state, &id).await.unwrap().unwrap().tags[0].name,
        "ost"
    );
    fs::remove_dir(&state.music_dir).unwrap();
    fs::rename(&offline, &state.music_dir).unwrap();
    fs::remove_file(&song).unwrap();
    scan_music_dir(state.clone()).await.unwrap();
    assert!(db::get_track(&state, &id).await.unwrap().is_none());
}

#[tokio::test]
async fn unavailable_music_root_does_not_erase_the_library() {
    let (_directory, state, id) = state_with_track(Path::new("song.wav")).await;
    let song = state.music_dir.join("song.wav");
    fs::write(&song, b"registered audio").unwrap();
    assert!(
        db::set_download_tags(&state, &id, &song, &["ost".into()])
            .await
            .unwrap()
    );
    let cover = state.covers_dir.join(format!("{id}_small.webp"));
    fs::write(&cover, b"cached cover").unwrap();
    let mut events = state.events.subscribe();

    fs::rename(&state.music_dir, state.data_dir.join("offline")).unwrap();
    fs::create_dir(&state.music_dir).unwrap();
    fs::write(state.music_dir.join(".DS_Store"), b"").unwrap();
    assert!(scan_music_dir(state.clone()).await.is_err());
    assert!(
        sync_changed_paths(state.clone(), vec![song.clone()])
            .await
            .is_err()
    );
    fs::remove_file(state.music_dir.join(".DS_Store")).unwrap();
    fs::remove_dir(&state.music_dir).unwrap();
    for replaced in [false, true] {
        if replaced {
            fs::write(&state.music_dir, b"not a directory").unwrap();
        }
        let full = scan_music_dir(state.clone()).await;
        let watcher = sync_changed_paths(state.clone(), vec![state.music_dir.clone()]).await;
        let track = db::get_track(&state, &id).await.unwrap().unwrap();
        assert_eq!(track.tags[0].name, "ost");
        assert!(db::track_tags_finalized(&state, &id).await.unwrap());
        assert!(cover.is_file());
        assert!(events.try_recv().is_err());
        assert!(full.is_err());
        assert!(watcher.is_err());
    }
}

#[tokio::test]
async fn paths_replaced_with_a_different_file_type_remove_stale_tracks() {
    for scan_all in [false, true] {
        for ancestor_replaced in [false, true] {
            let (_directory, state, id) = state_with_track(Path::new("album/Song.mp3")).await;
            let album = state.music_dir.join("album");
            fs::create_dir(&album).unwrap();
            let song = album.join("Song.mp3");
            fs::write(&song, b"registered audio").unwrap();
            fs::remove_file(&song).unwrap();
            let changed = if ancestor_replaced {
                fs::remove_dir(&album).unwrap();
                fs::write(&album, b"not a directory").unwrap();
                album
            } else {
                fs::create_dir(&song).unwrap();
                song
            };
            if scan_all {
                scan_music_dir(state.clone()).await.unwrap();
            } else {
                sync_changed_paths(state.clone(), vec![changed.clone()])
                    .await
                    .unwrap();
            }
            assert!(db::get_track(&state, &id).await.unwrap().is_none());
            assert!(changed.exists());
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn path_lookup_failures_do_not_delete_registered_tracks() {
    use std::os::unix::fs::symlink;

    let (_directory, state, id) = state_with_track(Path::new("album/Song.mp3")).await;
    let album = state.music_dir.join("album");
    symlink("album", &album).unwrap();
    let track_path = album.join("Song.mp3");
    let mut events = state.events.subscribe();

    for full_scan in [false, true] {
        let result = if full_scan {
            scan_music_dir(state.clone()).await
        } else {
            sync_changed_paths(state.clone(), vec![track_path.clone()]).await
        };
        let error = result.unwrap_err();
        assert!(error.chain().any(|cause| {
            cause
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() != std::io::ErrorKind::NotFound)
        }));
        assert!(db::get_track(&state, &id).await.unwrap().is_some());
        assert!(events.try_recv().is_err());
    }
}
