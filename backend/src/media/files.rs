//! Blocking file publication, including in-place writes and recovery backups.

use std::{
    fs,
    io::{self, Read, Seek},
    path::{Path, PathBuf},
    time::SystemTime,
};

use anyhow::{Result, anyhow, ensure};
use tempfile::TempPath;

use crate::files::{
    AudioSourceChanged, audio_content_matches, file_signature, hash_audio_bytes,
    path_exists_as_different_file, paths_are_same_entry,
};

pub(super) struct PublicationSource<'a> {
    pub metadata: fs::Metadata,
    pub hash: Option<&'a str>,
    #[cfg(windows)]
    pub windows_identity: Option<String>,
}

#[derive(Debug)]
pub(crate) struct PublishedFile {
    pub(crate) path: PathBuf,
    pub(crate) metadata: fs::Metadata,
    original: PathBuf,
    original_mtime: SystemTime,
    file: fs::File,
    backup: Option<TempPath>,
    expected_hash: Option<String>,
    #[cfg(windows)]
    windows_identity: Option<String>,
}

fn verify_file(file: &fs::File, path: &Path, expected: &fs::Metadata) -> Result<()> {
    let signature = file_signature(expected);
    for current in [file.metadata()?, fs::metadata(path)?] {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            ensure!(
                current.dev() == expected.dev() && current.ino() == expected.ino(),
                AudioSourceChanged
            );
        }
        ensure!(file_signature(&current) == signature, AudioSourceChanged);
    }
    Ok(())
}

impl PublishedFile {
    pub(crate) fn commit(mut self) {
        if let Some(backup) = &mut self.backup {
            backup.disable_cleanup(false);
        }
    }

    fn verify(&self) -> Result<()> {
        #[cfg(windows)]
        if self.windows_identity.is_some() {
            ensure!(
                crate::files::windows_file_identity(&self.path) == self.windows_identity,
                AudioSourceChanged
            );
        }
        verify_file(&self.file, &self.path, &self.metadata)
    }

    fn validate_hash(&mut self) -> Result<()> {
        if let Some(expected) = &self.expected_hash {
            self.file.rewind()?;
            ensure!(
                hash_audio_bytes(&mut self.file)? == *expected,
                AudioSourceChanged
            );
        }
        self.verify()
    }

    fn partial_hash(&mut self, source: &Path) -> Result<String> {
        let written = self.file.stream_position()?;
        let mut backup = fs::File::open(self.backup.as_ref().expect("rewrites have a backup"))?;
        backup.seek(io::SeekFrom::Start(written))?;
        let remaining = self.metadata.len().saturating_sub(written);
        Ok(hash_audio_bytes(
            fs::File::open(source)?
                .take(written)
                .chain(backup.take(remaining)),
        )?)
    }

    fn refresh_metadata(&mut self) -> Result<()> {
        self.metadata = self
            .file
            .metadata()
            .map_err(|error| self.retain_backup(error.into()))?;
        Ok(())
    }

    fn restore(&mut self) -> Result<fs::Metadata> {
        self.validate_hash()?;
        if self.path != self.original {
            move_path(&self.path, &self.original)?;
            self.path.clone_from(&self.original);
            self.metadata = self.file.metadata()?;
            self.validate_hash()?;
        }
        if let Some(backup) = &self.backup {
            let mut input = fs::File::open(backup)?;
            self.expected_hash = Some(hash_audio_bytes(&mut input)?);
            input.rewind()?;
            self.verify()?;
            write_file(&mut input, &mut self.file)?;
        }
        self.file.set_modified(self.original_mtime)?;
        self.metadata = self.file.metadata()?;
        self.validate_hash()?;
        Ok(self.metadata.clone())
    }

    fn retain_backup(&self, error: anyhow::Error) -> anyhow::Error {
        if let Some(backup) = &self.backup {
            let message = format!("{error}. Original backup retained at {}", backup.display());
            error.context(message)
        } else {
            error
        }
    }

    pub(crate) fn rollback(
        mut self,
        error: anyhow::Error,
    ) -> (anyhow::Error, Option<fs::Metadata>) {
        match self.restore() {
            Ok(metadata) => {
                self.commit();
                (error, Some(metadata))
            }
            Err(restore_error) => {
                let message =
                    format!("Audio update failed: {error}. Recovery failed: {restore_error}");
                (self.retain_backup(error.context(message)), None)
            }
        }
    }
}

pub(super) fn publish_file(
    source: Option<&Path>,
    original: &Path,
    destination: &Path,
    modified: Option<SystemTime>,
    cache_dir: &Path,
    expected: PublicationSource<'_>,
    expected_hash: Option<String>,
) -> Result<PublishedFile> {
    if destination != original && path_exists_as_different_file(original, destination)? {
        return Err(anyhow!("A file with this name already exists"));
    }
    let original_mtime = expected.metadata.modified()?;
    let source_hash = expected.hash;
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(original)?;
    let mut published = PublishedFile {
        path: original.to_path_buf(),
        original: original.to_path_buf(),
        original_mtime,
        file,
        metadata: expected.metadata,
        #[cfg(windows)]
        windows_identity: expected.windows_identity,
        backup: None,
        expected_hash,
    };
    published.verify()?;
    if let Some(source) = source {
        let mut staged = fs::File::open(source)?;
        let mut path = allocate_path(cache_dir, "backup", original)?;
        let mut copy = fs::OpenOptions::new().write(true).open(&path)?;
        io::copy(&mut published.file, &mut copy)?;
        copy.sync_all()?;
        #[cfg(test)]
        tests::AFTER_BACKUP.with(|hook| {
            if let Some(change) = hook.take() {
                change(original);
            }
        });
        published.verify()?;
        // A writer can replace equal-length audio and restore the mtime while
        // the backup is in progress. Non-Unix signatures have no change time.
        #[cfg(not(unix))]
        {
            let backup_hash = crate::files::file_content_hash(&path)?;
            ensure!(
                source_hash.is_none_or(|hash| hash == backup_hash)
                    && audio_content_matches(original, &backup_hash)?,
                AudioSourceChanged
            );
        }
        path.disable_cleanup(true);
        published.backup = Some(path);
        let result = write_file(&mut staged, &mut published.file);
        published.refresh_metadata()?;
        if let Err(error) = result {
            published.expected_hash = Some(published.partial_hash(source).map_err(|check| {
                let message =
                    format!("Audio update failed: {error}. Cannot verify partial write: {check}");
                published.retain_backup(check.context(message))
            })?);
            return Err(published.rollback(error).0);
        }
    } else if let Some(hash) = source_hash {
        ensure!(audio_content_matches(original, hash)?, AudioSourceChanged);
    }
    if let Some(modified) = modified {
        if let Err(error) = published.file.set_modified(modified) {
            return Err(published.rollback(error.into()).0);
        }
        published.refresh_metadata()?;
    }
    if destination != original {
        published
            .verify()
            .map_err(|error| published.retain_backup(error))?;
        if let Err(error) = move_path(original, destination) {
            return Err(published.rollback(error).0);
        }
        published.path = destination.to_path_buf();
        #[cfg(test)]
        tests::AFTER_RENAME.with(|hook| {
            if let Some(change) = hook.take() {
                change(destination);
            }
        });
        published.refresh_metadata()?;
    }
    if published.expected_hash.is_some() || destination.parent() == original.parent() {
        published
            .validate_hash()
            .map_err(|error| published.retain_backup(error))?;
    }
    if let Some(source) = source {
        let _ = fs::remove_file(source);
    }
    Ok(published)
}

#[cfg(test)]
fn test_source(path: &Path) -> Result<PublicationSource<'_>> {
    Ok(PublicationSource {
        metadata: fs::metadata(path)?,
        hash: None,
        #[cfg(windows)]
        windows_identity: crate::files::windows_file_identity(path),
    })
}

#[cfg(test)]
pub(super) fn publish_updated_file(
    source: &Path,
    original: &Path,
    destination: &Path,
    modified: Option<SystemTime>,
    cache_dir: &Path,
) -> Result<()> {
    publish_file(
        Some(source),
        original,
        destination,
        modified,
        cache_dir,
        test_source(original)?,
        None,
    )?
    .commit();
    Ok(())
}

fn move_path(source: &Path, destination: &Path) -> Result<()> {
    #[cfg(test)]
    tests::create_competing_destination();
    let result = match rename_without_replace(source, destination) {
        Err(error) if error.kind() == io::ErrorKind::CrossesDevices => {
            copy_without_replace(source, destination).and_then(|()| fs::remove_file(source))
        }
        result => result,
    };
    if let Err(error) = result {
        if error.kind() == io::ErrorKind::AlreadyExists {
            // A rename between existing aliases was a no-op with fs::rename.
            // Never retry an overwriting rename, even after proving identity.
            if paths_are_same_entry(source, destination)? {
                return Ok(());
            }
            return Err(anyhow::Error::new(error).context("A file with this name already exists"));
        }
        return Err(error.into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn rename_without_replace(source: &Path, destination: &Path) -> io::Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};

    // Use the syscall backend: Rust's bundled musl lacks the renameat2 symbol
    // required by renamore, even when the running kernel supports it.
    renameat_with(CWD, source, CWD, destination, RenameFlags::NOREPLACE).map_err(Into::into)
}

#[cfg(not(target_os = "linux"))]
fn rename_without_replace(source: &Path, destination: &Path) -> io::Result<()> {
    renamore::rename_exclusive(source, destination)
}

pub(super) fn copy_over(source: &Path, destination: &Path) -> Result<()> {
    let mut output = fs::OpenOptions::new().write(true).open(destination)?;
    write_file(&mut fs::File::open(source)?, &mut output)
}

fn write_file(input: &mut fs::File, output: &mut fs::File) -> Result<()> {
    output.rewind()?;
    let length = io::copy(input, output)?;
    output.set_len(length)?;
    output.sync_all()?;
    Ok(())
}

fn copy_without_replace(source: &Path, destination: &Path) -> io::Result<()> {
    let mut input = fs::File::open(source)?;
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)?;
    if let Err(error) = io::copy(&mut input, &mut output).and_then(|_| {
        output.set_modified(input.metadata()?.modified()?)?;
        output.sync_all()
    }) {
        let _ = fs::remove_file(destination);
        return Err(error);
    }
    Ok(())
}

pub(super) fn allocate_path(dir: &Path, kind: &str, path: &Path) -> Result<TempPath> {
    fs::create_dir_all(dir)?;
    let suffix = path
        .extension()
        .and_then(|ext| ext.to_str())
        .filter(|ext| !ext.is_empty())
        .map(|ext| format!(".{ext}"))
        .unwrap_or_default();
    Ok(tempfile::Builder::new()
        .prefix(&format!(".mus-{kind}-"))
        .suffix(&suffix)
        .tempfile_in(dir)?
        .into_temp_path())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        io::Write,
    };

    const COMPETING_BYTES: &[u8] = b"competing file";

    fn publish_move(source: &Path, destination: &Path, modified: Option<SystemTime>) -> Result<()> {
        publish_file(
            None,
            source,
            destination,
            modified,
            source.parent().unwrap(),
            test_source(source)?,
            None,
        )?
        .commit();
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rename_emits_close_write_with_the_final_path_and_timestamp() {
        use notify::{
            EventKind, RecursiveMode, Watcher,
            event::{AccessKind, AccessMode},
        };
        use std::{
            sync::mpsc,
            time::{Duration, Instant},
        };
        let directory = tempfile::TempDir::new().unwrap();
        let source = directory.path().join("source.mp3");
        let destination = directory.path().join("destination.mp3");
        fs::write(&source, b"audio").unwrap();
        let (send, receive) = mpsc::channel();
        let mut watcher = notify::recommended_watcher(send).unwrap();
        watcher
            .watch(directory.path(), RecursiveMode::NonRecursive)
            .unwrap();
        let modified = SystemTime::now();
        publish_move(&source, &destination, Some(modified)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let event = receive
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("no final CLOSE_WRITE notification")
                .unwrap();
            if event.kind == EventKind::Access(AccessKind::Close(AccessMode::Write))
                && event.paths.contains(&destination)
            {
                assert_eq!(
                    fs::metadata(&destination).unwrap().modified().unwrap(),
                    modified
                );
                break;
            }
        }
    }
    std::thread_local! {
        static CREATE_BEFORE_RENAME: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
        pub(super) static AFTER_BACKUP: Cell<Option<fn(&Path)>> = const { Cell::new(None) };
        pub(super) static AFTER_RENAME: Cell<Option<fn(&Path)>> = const { Cell::new(None) };
    }

    #[test]
    fn a_changed_source_after_backup_is_never_overwritten() {
        fn change_bytes(path: &Path, replace: bool) {
            let mtime = fs::metadata(path).unwrap().modified().unwrap();
            if replace {
                fs::rename(path, path.with_extension("moved")).unwrap();
            }
            fs::write(path, COMPETING_BYTES).unwrap();
            fs::set_times(path, fs::FileTimes::new().set_modified(mtime)).unwrap();
        }

        for replace in [false, true] {
            let directory = tempfile::TempDir::new().unwrap();
            let original = directory.path().join("song.mp3");
            let cache = directory.path().join("cache");
            fs::create_dir(&cache).unwrap();
            let staged = cache.join("staged.mp3");
            let before: &[u8] = if cfg!(unix) {
                b"original"
            } else {
                b"original audio"
            };
            fs::write(&original, before).unwrap();
            fs::write(&staged, b"edited").unwrap();
            let change: fn(&Path) = if replace {
                |path| change_bytes(path, true)
            } else {
                |path| change_bytes(path, false)
            };
            AFTER_BACKUP.with(|hook| hook.set(Some(change)));
            let error =
                publish_updated_file(&staged, &original, &original, None, &cache).unwrap_err();
            assert!(error.is::<AudioSourceChanged>());
            assert_eq!(fs::read(&original).unwrap(), COMPETING_BYTES);
            if replace {
                assert_eq!(fs::read(original.with_extension("moved")).unwrap(), before);
            }
            assert_eq!(fs::read_dir(cache).unwrap().count(), 1);
        }
    }

    #[test]
    fn publication_rejects_different_bytes_even_when_the_final_fingerprint_matches() {
        let directory = tempfile::TempDir::new().unwrap();
        let original = directory.path().join("song.mp3");
        let destination = directory.path().join("renamed.mp3");
        let cache = directory.path().join("cache");
        fs::create_dir(&cache).unwrap();
        let staged = cache.join("staged.mp3");
        fs::write(&original, b"original").unwrap();
        fs::write(&staged, b"edited").unwrap();
        let hash = crate::files::file_content_hash(&staged).unwrap();
        AFTER_RENAME.with(|hook| hook.set(Some(|path| fs::write(path, COMPETING_BYTES).unwrap())));
        let error = publish_file(
            Some(&staged),
            &original,
            &destination,
            None,
            &cache,
            test_source(&original).unwrap(),
            Some(hash),
        )
        .expect_err("changed bytes accepted");
        assert!(error.is::<AudioSourceChanged>());
        assert_eq!(fs::read(destination).unwrap(), COMPETING_BYTES);
        assert!(!original.exists());
        let backup = fs::read_dir(cache)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path != &staged)
            .unwrap();
        assert_eq!(fs::read(backup).unwrap(), b"original");
    }

    #[test]
    fn failed_commit_does_not_restore_over_a_newer_edit_or_reused_path() {
        for replace_original in [false, true] {
            let directory = tempfile::TempDir::new().unwrap();
            let original = directory.path().join("song.mp3");
            let destination = directory.path().join("edited.mp3");
            let cache = directory.path().join("cache");
            fs::create_dir(&cache).unwrap();
            let staged = cache.join("staged.mp3");
            fs::write(&original, b"original").unwrap();
            fs::write(&staged, b"edited").unwrap();
            let hash = crate::files::file_content_hash(&staged).unwrap();
            let published = publish_file(
                Some(&staged),
                &original,
                &destination,
                None,
                &cache,
                test_source(&original).unwrap(),
                Some(hash),
            )
            .unwrap();
            let changed = if replace_original {
                &original
            } else {
                &destination
            };
            fs::write(changed, COMPETING_BYTES).unwrap();
            let (error, restored) = published.rollback(anyhow!("commit failed"));
            assert!(restored.is_none());
            assert_eq!(fs::read(changed).unwrap(), COMPETING_BYTES);
            if replace_original {
                assert_eq!(fs::read(destination).unwrap(), b"edited");
            } else {
                assert!(!original.exists());
            }
            let backup = fs::read_dir(cache).unwrap().next().unwrap().unwrap().path();
            assert!(error.to_string().contains(&backup.display().to_string()));
            assert_eq!(fs::read(backup).unwrap(), b"original");
        }
    }

    fn create_before_rename(destination: &Path) -> impl Drop {
        CREATE_BEFORE_RENAME.with(|slot| {
            assert!(slot.replace(Some(destination.to_path_buf())).is_none());
        });
        std::mem::DropGuard::new((), |()| {
            let _ = CREATE_BEFORE_RENAME.try_with(|slot| {
                if let Ok(mut slot) = slot.try_borrow_mut() {
                    slot.take();
                }
            });
        })
    }

    pub(super) fn create_competing_destination() {
        let destination = CREATE_BEFORE_RENAME.with(|slot| slot.borrow_mut().take());
        if let Some(destination) = destination {
            fs::File::create_new(destination)
                .unwrap()
                .write_all(COMPETING_BYTES)
                .unwrap();
        }
    }

    #[test]
    fn move_rejects_destination_created_after_conflict_check() {
        let directory = tempfile::TempDir::new().unwrap();
        let source = directory.path().join("source.mp3");
        let destination = directory.path().join("destination.mp3");
        fs::write(&source, b"original").unwrap();
        let _race = create_before_rename(&destination);

        let error = publish_move(&source, &destination, None).unwrap_err();
        assert_eq!(error.to_string(), "A file with this name already exists");
        assert_eq!(fs::read(&source).unwrap(), b"original");
        assert_eq!(fs::read(&destination).unwrap(), COMPETING_BYTES);
    }

    #[test]
    fn rewrite_restores_original_when_destination_created_after_conflict_check() {
        let directory = tempfile::TempDir::new().unwrap();
        let cache = directory.path().join("cache");
        fs::create_dir(&cache).unwrap();
        let staged = cache.join("staged.mp3");
        let original = directory.path().join("original.mp3");
        let destination = directory.path().join("destination.mp3");
        fs::write(&staged, b"edited audio").unwrap();
        fs::write(&original, b"original").unwrap();
        let modified = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        fs::set_times(&original, fs::FileTimes::new().set_modified(modified)).unwrap();
        let original_metadata = fs::metadata(&original).unwrap();
        let _race = create_before_rename(&destination);

        let error =
            publish_updated_file(&staged, &original, &destination, None, &cache).unwrap_err();
        assert_eq!(error.to_string(), "A file with this name already exists");
        assert_eq!(fs::read(&original).unwrap(), b"original");
        assert_eq!(fs::read(&destination).unwrap(), COMPETING_BYTES);
        assert_eq!(fs::read(&staged).unwrap(), b"edited audio");
        assert_eq!(
            fs::metadata(&original).unwrap().modified().unwrap(),
            original_metadata.modified().unwrap()
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(
                fs::metadata(&original).unwrap().ino(),
                original_metadata.ino()
            );
        }
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn move_preserves_destination_symlinks() {
        use std::os::unix::fs::symlink;

        let directory = tempfile::TempDir::new().unwrap();
        let source = directory.path().join("source.mp3");
        let destination = directory.path().join("destination.mp3");
        let absent = directory.path().join("absent.mp3");
        fs::write(&source, b"original").unwrap();

        for target in [&source, &absent] {
            symlink(target, &destination).unwrap();
            let error = publish_move(&source, &destination, None).unwrap_err();
            assert_eq!(error.to_string(), "A file with this name already exists");
            assert_eq!(fs::read(&source).unwrap(), b"original");
            assert_eq!(fs::read_link(&destination).unwrap(), *target);
            fs::remove_file(&destination).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn move_between_existing_hard_links_remains_a_no_op() {
        use std::os::unix::fs::MetadataExt;

        let directory = tempfile::TempDir::new().unwrap();
        let source = directory.path().join("source.mp3");
        let destination = directory.path().join("destination.mp3");
        fs::write(&source, b"original").unwrap();
        fs::hard_link(&source, &destination).unwrap();
        let original_inode = fs::metadata(&source).unwrap().ino();
        let modified = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);

        publish_move(&source, &destination, Some(modified)).unwrap();
        assert_eq!(fs::read(&source).unwrap(), b"original");
        assert_eq!(fs::read(&destination).unwrap(), b"original");
        assert_eq!(fs::metadata(&source).unwrap().ino(), original_inode);
        assert_eq!(fs::metadata(&destination).unwrap().ino(), original_inode);
        assert_eq!(fs::metadata(&source).unwrap().modified().unwrap(), modified);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn recovery_failure_retains_backup_and_original_io_cause() {
        use std::os::unix::fs::symlink;

        let directory = tempfile::TempDir::new().unwrap();
        let cache = directory.path().join("cache");
        fs::create_dir(&cache).unwrap();
        let staged = cache.join("staged.mp3");
        let original = directory.path().join("original.mp3");
        fs::write(&staged, b"edited audio").unwrap();
        // A device rejects set_len during both publication and recovery.
        symlink("/dev/null", &original).unwrap();

        let error = publish_updated_file(&staged, &original, &original, None, &cache).unwrap_err();
        let backups: Vec<_> = fs::read_dir(&cache)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(".mus-backup-")
            })
            .collect();
        assert_eq!(backups.len(), 1);
        let message = error.to_string();
        assert!(message.contains("Recovery failed:"), "{message}");
        assert!(message.contains(&backups[0].display().to_string()));
        assert_eq!(fs::metadata(&backups[0]).unwrap().len(), 0);
        assert_eq!(fs::read(&staged).unwrap(), b"edited audio");
        assert_eq!(fs::read_link(&original).unwrap(), Path::new("/dev/null"));
        assert_eq!(
            error.downcast_ref::<io::Error>().unwrap().kind(),
            io::ErrorKind::InvalidInput
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rewrite_then_rename_preserves_inode_and_xattrs() {
        use std::{os::unix::fs::MetadataExt, process::Command};

        let directory = tempfile::TempDir::new().unwrap();
        let cache = directory.path().join("cache");
        fs::create_dir(&cache).unwrap();
        let staged = cache.join("staged.mp3");
        let original = directory.path().join("original.mp3");
        let destination = directory.path().join("destination.mp3");
        fs::write(&original, b"original").unwrap();
        fs::write(&staged, b"edited audio").unwrap();
        let original_metadata = fs::metadata(&original).unwrap();
        assert!(Command::new("python3")
            .args([
                "-c",
                "import os, sys; os.setxattr(sys.argv[1], 'user.mus-publication', b'preserve-me')"
            ])
            .arg(&original)
            .status()
            .unwrap()
            .success());

        publish_updated_file(&staged, &original, &destination, None, &cache).unwrap();
        assert!(!original.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"edited audio");
        let published_metadata = fs::metadata(&destination).unwrap();
        assert_eq!(published_metadata.dev(), original_metadata.dev());
        assert_eq!(published_metadata.ino(), original_metadata.ino());
        assert!(Command::new("python3")
            .args(["-c", "import os, sys; assert os.getxattr(sys.argv[1], 'user.mus-publication') == b'preserve-me'"])
            .arg(&destination).status().unwrap().success());
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cross_device_move_rejects_destination_created_after_conflict_check() {
        use std::os::unix::fs::MetadataExt;

        let source_directory = tempfile::TempDir::new_in("/dev/shm").unwrap();
        let destination_directory = tempfile::TempDir::new().unwrap();
        assert_ne!(
            fs::metadata(source_directory.path()).unwrap().dev(),
            fs::metadata(destination_directory.path()).unwrap().dev()
        );
        let source = source_directory.path().join("source.mp3");
        let destination = destination_directory.path().join("destination.mp3");
        fs::write(&source, b"original").unwrap();
        let _race = create_before_rename(&destination);

        let error = publish_move(&source, &destination, None).unwrap_err();
        assert_eq!(error.to_string(), "A file with this name already exists");
        assert_eq!(fs::read(&source).unwrap(), b"original");
        assert_eq!(fs::read(&destination).unwrap(), COMPETING_BYTES);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cross_device_move_to_absent_destination_preserves_contents() {
        use std::os::unix::fs::MetadataExt;

        let source_directory = tempfile::TempDir::new_in("/dev/shm").unwrap();
        let destination_directory = tempfile::TempDir::new().unwrap();
        assert_ne!(
            fs::metadata(source_directory.path()).unwrap().dev(),
            fs::metadata(destination_directory.path()).unwrap().dev()
        );
        let source = source_directory.path().join("source.mp3");
        let destination = destination_directory.path().join("destination.mp3");
        fs::write(&source, b"original").unwrap();

        let modified = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        publish_move(&source, &destination, Some(modified)).unwrap();
        assert!(!source.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"original");
        assert_eq!(
            fs::metadata(&destination).unwrap().modified().unwrap(),
            modified
        );
    }

    #[test]
    fn move_to_absent_destination_preserves_contents() {
        let directory = tempfile::TempDir::new().unwrap();
        let source = directory.path().join("source.mp3");
        let destination = directory.path().join("destination.mp3");
        fs::write(&source, b"original").unwrap();

        publish_move(&source, &destination, None).unwrap();
        assert!(!source.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"original");
    }

    #[test]
    fn rewrite_in_place_preserves_the_path_and_removes_staging() {
        let directory = tempfile::TempDir::new().unwrap();
        let cache = directory.path().join("cache");
        fs::create_dir(&cache).unwrap();
        let staged = cache.join("staged.mp3");
        let original = directory.path().join("original.mp3");
        fs::write(&staged, b"replaced").unwrap();
        fs::write(&original, b"original").unwrap();

        publish_updated_file(&staged, &original, &original, None, &cache).unwrap();
        assert_eq!(fs::read(&original).unwrap(), b"replaced");
        assert!(!staged.exists());
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
    }

    #[test]
    fn move_rejects_distinct_destination_with_matching_metadata() {
        let directory = tempfile::TempDir::new().unwrap();
        let source = directory.path().join("source.mp3");
        let destination = directory.path().join("destination.mp3");
        fs::write(&source, b"original").unwrap();
        fs::write(&destination, b"existing").unwrap();
        let modified = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        fs::set_times(&source, fs::FileTimes::new().set_modified(modified)).unwrap();
        fs::set_times(&destination, fs::FileTimes::new().set_modified(modified)).unwrap();
        assert_eq!(
            fs::metadata(&source).unwrap().len(),
            fs::metadata(&destination).unwrap().len()
        );
        assert_eq!(
            fs::metadata(&source).unwrap().modified().unwrap(),
            fs::metadata(&destination).unwrap().modified().unwrap()
        );

        let error = publish_move(&source, &destination, None).unwrap_err();
        assert_eq!(error.to_string(), "A file with this name already exists");
        assert_eq!(fs::read(&source).unwrap(), b"original");
        assert_eq!(fs::read(&destination).unwrap(), b"existing");
    }

    #[test]
    fn rewrite_rejects_distinct_destination_with_matching_metadata() {
        let directory = tempfile::TempDir::new().unwrap();
        let cache = directory.path().join("cache");
        fs::create_dir(&cache).unwrap();
        let staged = cache.join("staged.mp3");
        let original = directory.path().join("original.mp3");
        let destination = directory.path().join("destination.mp3");
        fs::write(&staged, b"replaced").unwrap();
        fs::write(&original, b"original").unwrap();
        fs::write(&destination, b"existing").unwrap();
        let modified = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        fs::set_times(&original, fs::FileTimes::new().set_modified(modified)).unwrap();
        fs::set_times(&destination, fs::FileTimes::new().set_modified(modified)).unwrap();
        let original_meta = fs::metadata(&original).unwrap();
        let destination_meta = fs::metadata(&destination).unwrap();
        assert_eq!(original_meta.len(), destination_meta.len());
        assert_eq!(
            original_meta.modified().unwrap(),
            destination_meta.modified().unwrap()
        );

        let error = publish_updated_file(&staged, &original, &destination, Some(modified), &cache)
            .unwrap_err();
        assert_eq!(error.to_string(), "A file with this name already exists");
        assert_eq!(fs::read(&original).unwrap(), b"original");
        assert_eq!(fs::read(&destination).unwrap(), b"existing");
        assert_eq!(fs::read(&staged).unwrap(), b"replaced");
        assert_eq!(
            fs::metadata(&original).unwrap().modified().unwrap(),
            original_meta.modified().unwrap()
        );
        assert_eq!(
            fs::metadata(&destination).unwrap().modified().unwrap(),
            destination_meta.modified().unwrap()
        );
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
    }
}
