#[cfg(any(unix, test))]
#[cfg_attr(not(unix), allow(dead_code))]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub(crate) use unix::{PathPlan, apply, installed, pending, plan, remove};
#[cfg(windows)]
pub(crate) use windows::{PathPlan, apply, installed, pending, plan, remove};
