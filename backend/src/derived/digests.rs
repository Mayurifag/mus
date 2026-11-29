use std::{
    fs::File,
    io::{self, Seek},
    path::Path,
};

#[cfg(unix)]
use std::{
    collections::VecDeque,
    fs::Metadata,
    os::unix::fs::MetadataExt,
    sync::{Arc, Mutex},
};

use crate::{
    db::TrackSource,
    error::AppError,
    files::{file_signature, hash_audio_bytes, inode},
};

use super::StreamFile;

#[cfg(all(test, unix))]
type BeforeHash = Arc<dyn Fn(&Path) + Send + Sync>;

#[derive(Clone, Default)]
pub(crate) struct StreamDigests {
    #[cfg(unix)]
    recent: Arc<Mutex<VecDeque<(FileIdentity, String)>>>,
    #[cfg(all(test, unix))]
    before_hash: Option<BeforeHash>,
}

impl StreamDigests {
    #[cfg(all(test, unix))]
    pub(crate) fn with_before_hash(before_hash: impl Fn(&Path) + Send + Sync + 'static) -> Self {
        Self {
            before_hash: Some(Arc::new(before_hash)),
            ..Self::default()
        }
    }

    pub(crate) fn open(
        &self,
        path: &Path,
        expected_size: Option<u64>,
    ) -> Result<StreamFile, AppError> {
        self.open_file(path, expected_size).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                AppError::not_found("Audio stream not found")
            } else {
                error.into()
            }
        })
    }

    pub(crate) fn verify_source(&self, source: &TrackSource, id: &str) -> Result<(), AppError> {
        let (file, metadata) = open_source_file(source)?;
        if cfg!(unix) && source.file_signature.is_some() {
            return Ok(());
        }
        if self
            .hash_file_fresh(&source.path, file, metadata, None)?
            .hash
            != id
        {
            return Err(AppError::conflict("Audio file changed"));
        }
        Ok(())
    }

    pub(crate) fn open_source_for_encoding(
        &self,
        source: &TrackSource,
        id: &str,
    ) -> Result<File, AppError> {
        let (file, metadata) = open_source_file(source)?;
        let stream = self.hash_file_fresh(&source.path, file, metadata, None)?;
        if stream.hash != id {
            return Err(AppError::conflict("Audio file changed"));
        }
        Ok(stream.file)
    }

    fn open_file(&self, path: &Path, expected_size: Option<u64>) -> io::Result<StreamFile> {
        let (file, metadata) = open_file(path, expected_size)?;
        self.hash_file(path, file, metadata, expected_size)
    }

    fn hash_file(
        &self,
        _path: &Path,
        file: File,
        metadata: std::fs::Metadata,
        expected_size: Option<u64>,
    ) -> io::Result<StreamFile> {
        #[cfg(unix)]
        let size = metadata.len();
        #[cfg(unix)]
        let identity = FileIdentity::from(&metadata);
        #[cfg(unix)]
        if let Some(hash) = self.lookup(&identity) {
            return Ok(StreamFile { file, size, hash });
        }

        let stream = self.hash_file_fresh(_path, file, metadata, expected_size)?;
        #[cfg(unix)]
        if identity.inode != 0 && identity.changed != (0, 0) {
            self.remember(identity, stream.hash.clone());
        }
        Ok(stream)
    }

    fn hash_file_fresh(
        &self,
        _path: &Path,
        mut file: File,
        metadata: std::fs::Metadata,
        expected_size: Option<u64>,
    ) -> io::Result<StreamFile> {
        let size = metadata.len();
        #[cfg(unix)]
        let identity = FileIdentity::from(&metadata);
        #[cfg(not(unix))]
        let identity = file_signature(&metadata);
        #[cfg(all(test, unix))]
        if let Some(before_hash) = &self.before_hash {
            before_hash(_path);
        }
        let hash = hash_audio_bytes(&mut file)?;
        let after = file.metadata()?;
        if expected_size.is_some_and(|expected| after.len() != expected) {
            return Err(io::ErrorKind::NotFound.into());
        }
        #[cfg(unix)]
        {
            if FileIdentity::from(&after) != identity
                && (expected_size.is_none() || after.nlink() != 0)
            {
                return Err(io::Error::other("Audio file changed while hashing"));
            }
        }
        #[cfg(not(unix))]
        if file_signature(&after) != identity {
            return Err(io::Error::other("Audio file changed while hashing"));
        }
        file.rewind()?;
        Ok(StreamFile { file, size, hash })
    }

    #[cfg(unix)]
    fn lookup(&self, identity: &FileIdentity) -> Option<String> {
        let mut recent = self.recent.lock().ok()?;
        let index = recent.iter().rposition(|(file, _)| file == identity)?;
        let entry = recent.remove(index)?;
        let hash = entry.1.clone();
        recent.push_back(entry);
        Some(hash)
    }

    #[cfg(unix)]
    fn remember(&self, identity: FileIdentity, hash: String) {
        const RETAINED_DIGESTS: usize = 256;
        if let Ok(mut recent) = self.recent.lock() {
            if recent.iter().any(|(file, _)| *file == identity) {
                return;
            }
            if recent.len() == RETAINED_DIGESTS {
                recent.pop_front();
            }
            recent.push_back((identity, hash));
        }
    }
}

fn open_source_file(source: &TrackSource) -> Result<(File, std::fs::Metadata), AppError> {
    let (file, metadata) = open_file(&source.path, None).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            AppError::not_found("Audio file not found")
        } else {
            error.into()
        }
    })?;
    if source
        .inode
        .is_some_and(|expected| inode(&metadata) != Some(expected))
        || source
            .file_signature
            .as_ref()
            .is_some_and(|expected| file_signature(&metadata) != *expected)
    {
        return Err(AppError::conflict("Audio file changed"));
    }
    Ok((file, metadata))
}

fn open_file(path: &Path, expected_size: Option<u64>) -> io::Result<(File, std::fs::Metadata)> {
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    let size = metadata.len();
    if !metadata.is_file() || size == 0 || expected_size.is_some_and(|expected| size != expected) {
        return Err(io::ErrorKind::NotFound.into());
    }
    Ok((file, metadata))
}

#[cfg(unix)]
#[derive(PartialEq, Eq)]
struct FileIdentity {
    device: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

#[cfg(unix)]
impl From<&Metadata> for FileIdentity {
    fn from(metadata: &Metadata) -> Self {
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.len(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        }
    }
}
