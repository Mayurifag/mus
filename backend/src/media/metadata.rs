//! Format metadata inspection and classification of ffprobe input rejections.

use std::{fmt, path::Path, process::Output, time::Duration};

use anyhow::{Result, anyhow};
use serde_json::Value;
#[cfg(not(test))]
use tokio::process::Command;

use crate::{
    audio_names::{normalize_artists, normalize_text},
    process::run_command_output,
};

/// Normalized ffprobe metadata, with filename/unknown-artist fallbacks.
#[derive(Debug)]
pub struct MediaMetadata {
    /// Unicode NFC title, falling back to the filename stem.
    pub title: String,
    /// Semicolon-separated normalized credits, or `Unknown Artist`.
    pub artist: String,
    /// Truncated whole seconds; zero for unavailable or invalid duration.
    pub duration: i64,
    /// Whether an artist tag was present before fallback, including an empty tag.
    pub has_artist: bool,
    /// Whether the file contains a video stream, including attached artwork.
    pub has_video: bool,
}

/// Media rejected by ffprobe or confirmed to have no audio stream.
#[derive(Debug)]
pub(crate) struct RejectedMedia(String);

impl fmt::Display for RejectedMedia {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for RejectedMedia {}

/// Reads format metadata with a 30-second ffprobe deadline.
///
/// # Errors
/// Returns errors for subprocess failures, timeouts, invalid JSON, or a stream
/// list without audio. Invalid duration values use zero.
///
/// # Panics
/// Panics if polled without a Tokio runtime with I/O and time enabled.
pub async fn read_metadata(path: &Path) -> Result<MediaMetadata> {
    #[cfg(not(test))]
    let mut command = Command::new("ffprobe");
    #[cfg(test)]
    let mut command = tests::probe_command();
    command
        .args([
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_entries",
            "format=duration:format_tags=title,artist:stream=codec_type:stream_tags=title,artist",
        ])
        .arg(path);
    let output = run_command_output(command, Duration::from_secs(30)).await?;
    if !output.status.success() {
        let message = ffprobe_error_message(&output);
        // Preserve the scanner's skip policy for ffprobe's ordinary failure exit.
        // Crashes and other abnormal exits are not evidence of unparseable audio.
        return Err(if output.status.code() == Some(1) {
            RejectedMedia(message).into()
        } else {
            anyhow!(message)
        });
    }
    let data: Value = serde_json::from_slice(&output.stdout)?;
    let format = &data["format"];
    let streams = data["streams"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let audio = streams
        .iter()
        .find(|stream| stream["codec_type"] == "audio");
    if audio.is_none() && data["streams"].is_array() {
        return Err(RejectedMedia("No audio stream found".into()).into());
    }
    let tag = |name: &str| {
        [Some(&format["tags"]), audio.map(|stream| &stream["tags"])]
            .into_iter()
            .flatten()
            .filter_map(Value::as_object)
            .flat_map(|tags| tags.iter())
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .and_then(|(_, value)| value.as_str())
    };
    let title = tag("title");
    let artist = tag("artist");
    Ok(MediaMetadata {
        title: normalize_text(title.unwrap_or_else(|| {
            path.file_stem()
                .and_then(|v| v.to_str())
                .unwrap_or("Unknown Title")
        })),
        artist: normalize_artists(artist.unwrap_or("Unknown Artist")),
        duration: format
            .get("duration")
            .and_then(Value::as_str)
            .and_then(parse_duration_seconds)
            .unwrap_or(0),
        has_artist: artist.is_some(),
        has_video: streams.iter().any(|stream| stream["codec_type"] == "video"),
    })
}

fn parse_duration_seconds(value: &str) -> Option<i64> {
    whole_seconds(value.parse().ok()?)
}

pub(super) fn whole_seconds(seconds: f64) -> Option<i64> {
    if seconds < 0.0 {
        return None;
    }
    let duration = Duration::try_from_secs_f64(seconds.trunc()).ok()?;
    i64::try_from(duration.as_secs()).ok()
}

fn ffprobe_error_message(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if stderr.is_empty() {
        format!("ffprobe failed ({})", output.status)
    } else {
        format!("ffprobe failed ({}): {}", output.status, stderr)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::parse_duration_seconds;
    use std::{
        cell::RefCell,
        marker::PhantomData,
        path::{Path, PathBuf},
        rc::Rc,
    };
    use tokio::process::Command;

    std::thread_local! {
        static PROBE_PROGRAM: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
    }

    // Keep the override and its cleanup on the scanner test's current-thread runtime.
    pub(crate) struct ProbeProgram {
        previous: Option<PathBuf>,
        _thread: PhantomData<Rc<()>>,
    }

    impl ProbeProgram {
        pub(crate) fn use_program(program: PathBuf) -> Self {
            Self {
                previous: PROBE_PROGRAM.with(|slot| slot.replace(Some(program))),
                _thread: PhantomData,
            }
        }
    }

    impl Drop for ProbeProgram {
        fn drop(&mut self) {
            PROBE_PROGRAM.with(|slot| slot.replace(self.previous.take()));
        }
    }

    pub(super) fn probe_command() -> Command {
        PROBE_PROGRAM.with(|slot| {
            Command::new(
                slot.borrow()
                    .as_deref()
                    .unwrap_or_else(|| Path::new("ffprobe")),
            )
        })
    }

    #[tokio::test]
    async fn video_only_media_is_a_scanner_rejection() {
        let directory = tempfile::TempDir::new().unwrap();
        let path = directory.path().join("video.m4a");
        let output = Command::new("ffmpeg")
            .args(["-f", "lavfi", "-i", "color=s=16x16:d=0.1"])
            .args(["-c:v", "mpeg4", "-f", "mp4"])
            .arg(&path)
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let error = super::read_metadata(&path).await.unwrap_err();
        assert!(error.is::<super::RejectedMedia>(), "{error:#}");
        assert_eq!(error.to_string(), "No audio stream found");
    }

    #[test]
    fn duration_seconds_truncates_fractions_without_saturating_invalid_values() {
        for (input, expected) in [("123.75", 123), ("0.9999999999", 0), ("0", 0)] {
            assert_eq!(parse_duration_seconds(input), Some(expected));
        }
        for input in [
            "NaN",
            "inf",
            "-inf",
            "-1",
            "-0.5",
            "1e20",
            "9223372036854775808",
            "N/A",
        ] {
            assert_eq!(parse_duration_seconds(input), None, "{input}");
        }
    }
}
