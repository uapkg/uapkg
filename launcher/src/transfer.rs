use crate::{notices, storage};
use anyhow::Result;
use std::{
    fmt,
    fs::File,
    io,
    path::Path,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

/// Copies of an automatic transfer share one monotonic deadline across both products.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Transfer {
    deadline: Option<Instant>,
    visible: bool,
}

impl Transfer {
    pub(crate) fn automatic() -> Self {
        Self {
            deadline: Some(Instant::now() + Duration::from_secs(60)),
            visible: true,
        }
    }

    pub(crate) fn explicit() -> Self {
        Self {
            deadline: None,
            visible: true,
        }
    }

    pub(crate) fn with_progress(self, visible: bool) -> Self {
        Self { visible, ..self }
    }

    pub(crate) fn visible(self) -> bool {
        self.visible
    }

    pub(crate) fn is_automatic(self) -> bool {
        self.deadline.is_some()
    }

    pub(crate) fn check_budget(self) -> Result<()> {
        self.timeout(Duration::MAX).map(|_| ())
    }

    pub(crate) fn lock(self, path: &Path) -> Result<File> {
        if !self.is_automatic() {
            return storage::lock(path);
        }
        loop {
            let wait = self.timeout(Duration::from_millis(25))?;
            if let Some(file) = storage::try_lock(path)? {
                return Ok(file);
            }
            thread::sleep(wait);
        }
    }

    pub(crate) fn timeout(self, request_limit: Duration) -> Result<Duration> {
        let Some(deadline) = self.deadline else {
            return Ok(request_limit);
        };
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Automatic update time limit reached.",
            )
            .into());
        }
        Ok(remaining.min(request_limit))
    }

    pub(crate) fn index_limit(self) -> Duration {
        Duration::from_secs(if self.is_automatic() { 3 } else { 10 })
    }

    pub(crate) fn archive_limit(self, product: &str) -> Result<Duration> {
        let seconds = match (self.is_automatic(), product) {
            (true, "launcher") => 15,
            (true, "cli") => 45,
            (false, "launcher") => 120,
            (false, "cli") => 600,
            _ => anyhow::bail!("Unknown release product."),
        };
        Ok(Duration::from_secs(seconds))
    }

    pub(crate) fn status(self, message: fmt::Arguments<'_>) {
        if self.visible {
            notices::status(message);
        }
    }

    pub(crate) fn metadata_stage<T>(
        self,
        announce: impl FnOnce() + Send,
        work: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        self.check_budget()?;
        if !self.visible {
            return work();
        }
        if self.is_automatic() {
            with_delayed_notice(Duration::from_secs(2), announce, work)
        } else {
            announce();
            work()
        }
    }
}

/// Signal completion from the calling thread. Joining the timer prevents a late
/// progress line from leaking into command output after the stage has finished.
fn with_delayed_notice<T>(
    grace: Duration,
    announce: impl FnOnce() + Send,
    work: impl FnOnce() -> T,
) -> T {
    thread::scope(|scope| {
        let announce_at = Instant::now() + grace;
        let (done, completion) = mpsc::channel::<()>();
        scope.spawn(move || {
            if matches!(
                completion.recv_timeout(announce_at.saturating_duration_since(Instant::now())),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                announce();
            }
        });
        let result = work();
        drop(done);
        result
    })
}

pub(crate) fn timed_out(error: &anyhow::Error) -> bool {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(error.as_ref());
    while let Some(cause) = current {
        if cause
            .downcast_ref::<reqwest::Error>()
            .is_some_and(reqwest::Error::is_timeout)
        {
            return true;
        }
        if let Some(io) = cause.downcast_ref::<io::Error>() {
            if io.kind() == io::ErrorKind::TimedOut {
                return true;
            }
            // A blocking body read can put a reqwest error inside io::Error.
            if let Some(inner) = io.get_ref() {
                current = Some(inner);
                continue;
            }
        }
        current = cause.source();
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_share_the_remaining_budget_and_explicit_requests_use_their_own_limit() {
        let automatic = Transfer::automatic();
        assert_eq!(automatic.deadline, automatic.with_progress(false).deadline);
        assert!(automatic.timeout(Duration::from_secs(70)).unwrap() <= Duration::from_secs(60));
        assert_eq!(
            automatic.archive_limit("cli").unwrap(),
            Duration::from_secs(45)
        );
        assert_eq!(
            automatic.archive_limit("launcher").unwrap(),
            Duration::from_secs(15)
        );
        let expired = Transfer {
            deadline: Some(Instant::now()),
            ..automatic
        };
        assert!(timed_out(
            &expired.with_progress(false).check_budget().unwrap_err()
        ));
        let explicit = Transfer::explicit();
        assert_eq!(
            explicit
                .timeout(explicit.archive_limit("cli").unwrap())
                .unwrap(),
            Duration::from_secs(600)
        );
        assert_eq!(
            explicit.archive_limit("launcher").unwrap(),
            Duration::from_secs(120)
        );
        assert!(!timed_out(&anyhow::anyhow!(
            "signature verification failed"
        )));
    }

    #[test]
    fn automatic_lock_wait_uses_the_same_deadline_as_the_requests() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("version.lock");
        let _held = storage::lock(&path).unwrap();
        let transfer = Transfer {
            deadline: Some(Instant::now() + Duration::from_millis(45)),
            visible: false,
        };
        assert!(timed_out(&transfer.lock(&path).unwrap_err()));
        assert!(timed_out(
            &transfer.timeout(Duration::from_secs(3)).unwrap_err()
        ));
    }

    #[test]
    fn explicit_stages_announce_before_work_and_quiet_stages_skip_announcements() {
        let (announced, notices) = mpsc::channel();
        for transfer in [
            Transfer::explicit(),
            Transfer::explicit().with_progress(false),
            Transfer::automatic().with_progress(false),
        ] {
            transfer
                .metadata_stage(
                    || announced.send(()).unwrap(),
                    || {
                        assert_eq!(notices.try_recv().is_ok(), transfer.visible());
                        Ok(())
                    },
                )
                .unwrap();
        }
    }

    #[test]
    fn fast_stage_cancels_its_timer_and_slow_stage_announces_while_work_is_in_progress() {
        with_delayed_notice(
            Duration::from_secs(60),
            || panic!("fast stage announced"),
            || (),
        );
        let (announced, receiver) = mpsc::channel();
        with_delayed_notice(
            Duration::ZERO,
            || announced.send(()).unwrap(),
            || receiver.recv_timeout(Duration::from_secs(5)).unwrap(),
        );
        assert!(receiver.try_recv().is_err());
    }
}
