//! Server startup, storage initialization, and background task wiring.

use std::{
    collections::HashMap,
    env, fs,
    future::{Future, IntoFuture},
    io,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result};
use mus_backend::{
    app::app,
    db::{backfill_cover_thumbhashes, init_db},
    process::command_output_text_with_timeout,
    scanner::{scan_music_dir, watch_music_dir},
    state::AppState,
};
use rusqlite::{Connection, OpenFlags};
use tokio::sync::broadcast;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(env::var("LOG_LEVEL").unwrap_or_else(|_| "info".into()))
        .init();

    let stop = shutdown_signal()?;
    tokio::pin!(stop);
    let state = tokio::select! {
        biased;
        () = &mut stop => return Ok(()),
        result = build_state() => result?,
    };
    let port = env::var("PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(8001);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let jobs = state.jobs.clone();
    let shutdown = state.shutdown.clone();
    jobs.spawn({
        let state = state.clone();
        async move {
            if let Err(error) = scan_music_dir(state.clone()).await {
                tracing::warn!("failed to scan music directory: {error}");
            }
        }
    });
    jobs.spawn(watch_music_dir(state.clone()));
    // Preview backfill must not delay startup or hold the API's connection lock.
    jobs.spawn_blocking({
        let database = state.data_dir.join(".cache/mus.db");
        let covers_dir = state.covers_dir.clone();
        move || {
            let result = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)
                .map_err(anyhow::Error::from)
                .and_then(|mut conn| backfill_cover_thumbhashes(&mut conn, &covers_dir));
            if let Err(error) = result {
                tracing::warn!(%error, "failed to backfill cover previews");
            }
        }
    });
    tracing::info!("listening on {addr}");
    let server = axum::serve(listener, app(state))
        .with_graceful_shutdown(shutdown.clone().cancelled_owned())
        .into_future();
    tokio::pin!(server);
    tokio::select! {
        result = &mut server => result?,
        () = &mut stop => {
            tracing::info!("shutting down");
            shutdown.cancel();
            // Leave time for the runtime to finish any blocking writes before
            // Watchtower's 30-second stop timeout.
            tokio::time::timeout(Duration::from_secs(25), async {
                server.await?;
                jobs.close();
                jobs.wait().await;
                Ok::<_, io::Error>(())
            })
            .await
            .context("application shutdown timed out")??;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn shutdown_signal() -> io::Result<impl Future<Output = ()>> {
    use tokio::signal::unix::{SignalKind, signal};

    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    Ok(async move {
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
        }
    })
}

#[cfg(not(unix))]
fn shutdown_signal() -> io::Result<impl Future<Output = ()>> {
    Ok(async {
        if let Err(error) = tokio::signal::ctrl_c().await {
            tracing::warn!(%error, "failed to listen for Ctrl+C");
            std::future::pending::<()>().await;
        }
    })
}

async fn build_state() -> Result<AppState> {
    let data_dir = PathBuf::from(env::var("DATA_DIR_PATH").unwrap_or_else(|_| "./app_data".into()));
    let music_dir = data_dir.join("music");
    let cache_dir = data_dir.join(".cache");
    let covers_dir = cache_dir.join("covers");
    let static_dir = env::var("STATIC_DIR_PATH").ok().map(PathBuf::from);
    let static_dir = match static_dir {
        Some(path)
            if tokio::fs::metadata(&path)
                .await
                .is_ok_and(|meta| meta.is_dir()) =>
        {
            Some(path)
        }
        _ => None,
    };
    let database = cache_dir.join("mus.db");
    let legacy_database = data_dir.join("mus.db");
    let legacy_covers = data_dir.join("covers");
    let setup_covers_dir = covers_dir.clone();
    let conn = tokio::task::spawn_blocking(move || -> Result<Connection> {
        anyhow::ensure!(
            database.try_exists()? || !legacy_database.try_exists()?,
            "Legacy database found at {}. Migrate the library with the previous release before starting this version.",
            legacy_database.display()
        );
        anyhow::ensure!(
            setup_covers_dir.try_exists()? || !legacy_covers.try_exists()?,
            "Legacy covers found at {}. Migrate the library with the previous release before starting this version.",
            legacy_covers.display()
        );
        fs::create_dir_all(setup_covers_dir)?;
        let mut conn = Connection::open(database)?;
        init_db(&mut conn)?;
        Ok(conn)
    })
    .await??;

    let (events, _) = broadcast::channel(100);
    Ok(AppState {
        db: Arc::new(Mutex::new(conn)),
        data_dir,
        static_dir,
        music_dir,
        covers_dir,
        events,
        download_lock: Arc::new(tokio::sync::Semaphore::new(1)),
        mutation_locks: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
        app_date: env::var("BUILD_DATE")
            .ok()
            .and_then(|v| v.get(..10).map(str::to_string))
            .unwrap_or_else(|| "unknown".into()),
        commit_sha: env::var("COMMIT_SHA").ok().filter(|v| !v.is_empty()),
        yt_dlp_version: Arc::new(tokio::sync::Mutex::new(
            command_output_text_with_timeout("yt-dlp", &["--version"], Duration::from_secs(10))
                .await
                .ok(),
        )),
        shutdown: Default::default(),
        jobs: Default::default(),
    })
}
