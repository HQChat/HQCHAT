//! What a worker does to itself before it reads untrusted bytes.
//!
//! On Linux, in this order:
//!
//! 1. compile the seccomp allow-list (it allocates, so before the memory cap);
//! 2. a Landlock ruleset that handles every filesystem right, network right
//!    and scope it knows of and grants none, where the kernel has Landlock;
//! 3. resource limits: address space, CPU time, no new files, no new
//!    processes, no file writes, no core dumps;
//! 4. the seccomp filter: read, write, memory management, signal returns,
//!    futex, the clock, random bytes and exit. Any other syscall kills the
//!    process. Memory can never be mapped or made executable.
//!
//! The worker already holds its only descriptors (stdin, stdout, and stderr
//! on /dev/null). Other Unix systems get step 3 only and report
//! [`Confinement::ResourceLimitsOnly`], which the app does not accept for
//! media.

use thiserror::Error;

use crate::frame::Confinement;

/// The caps a worker sets on itself, from its command line.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Caps {
    /// Address space, in MiB.
    pub memory_mib: u32,
    /// CPU time, in seconds.
    pub cpu_seconds: u32,
}

/// A step of confinement failed: the worker stops before it reads input.
#[derive(Debug, Error)]
#[non_exhaustive]
pub enum ConfineError {
    /// Setting a resource limit failed.
    #[error("a resource limit could not be set")]
    Limit(#[source] std::io::Error),
    /// The Landlock ruleset failed on a kernel that has Landlock.
    #[cfg(target_os = "linux")]
    #[error("the Landlock ruleset could not be applied")]
    Landlock(#[source] landlock::RulesetError),
    /// Building or installing the seccomp filter failed.
    #[cfg(target_os = "linux")]
    #[error("the seccomp filter could not be applied")]
    Seccomp(#[source] seccompiler::Error),
    /// This platform has no worker confinement.
    #[error("this platform cannot confine a worker")]
    Unsupported,
}

/// Confines the calling process, which must be single-threaded.
pub fn apply(caps: Caps) -> Result<Confinement, ConfineError> {
    imp::apply(caps)
}

/// Caps the calling process's CPU time at `seconds` and turns off core
/// dumps, for a worker that cannot take [`apply`]: an Android isolated
/// process, whose runtime reserves more address space at start than any
/// useful memory cap and opens files after it starts. A decoder that spins
/// past the cap is killed by the kernel (SIGXCPU), whatever the app does.
#[cfg(unix)]
pub fn cap_cpu(seconds: u32) -> Result<(), ConfineError> {
    use rlimit::{Resource, setrlimit};

    let cpu = u64::from(seconds);
    setrlimit(Resource::CPU, cpu, cpu).map_err(ConfineError::Limit)?;
    setrlimit(Resource::CORE, 0, 0).map_err(ConfineError::Limit)
}

/// This platform has no resource limits.
#[cfg(not(unix))]
pub fn cap_cpu(_seconds: u32) -> Result<(), ConfineError> {
    Err(ConfineError::Unsupported)
}

#[cfg(unix)]
fn limits(caps: Caps) -> Result<(), ConfineError> {
    use rlimit::{Resource, setrlimit};

    let mib = u64::from(caps.memory_mib);
    let memory = mib.saturating_mul(1024 * 1024);
    let cpu = u64::from(caps.cpu_seconds);
    for (resource, value) in [
        (Resource::AS, memory),
        (Resource::CPU, cpu),
        (Resource::NOFILE, 0),
        (Resource::NPROC, 0),
        (Resource::FSIZE, 0),
        (Resource::CORE, 0),
    ] {
        setrlimit(resource, value, value).map_err(ConfineError::Limit)?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
mod imp {
    use std::collections::BTreeMap;

    use landlock::{ABI, Access, AccessFs, AccessNet, Ruleset, RulesetAttr, Scope};
    use seccompiler::{
        BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompFilter,
        SeccompRule, TargetArch,
    };

    use super::{Caps, ConfineError, limits};
    use crate::frame::Confinement;

    /// The newest Landlock ABI this build knows. Older kernels enforce what
    /// they support; the seccomp filter does not depend on Landlock.
    const LANDLOCK_ABI: ABI = ABI::V6;

    pub(super) fn apply(caps: Caps) -> Result<Confinement, ConfineError> {
        let program = filter()?;
        Ruleset::default()
            .handle_access(AccessFs::from_all(LANDLOCK_ABI))
            .and_then(|r| r.handle_access(AccessNet::from_all(LANDLOCK_ABI)))
            .and_then(|r| r.scope(Scope::from_all(LANDLOCK_ABI)))
            .and_then(|r| r.create())
            .and_then(|r| r.restrict_self())
            .map_err(ConfineError::Landlock)?;
        limits(caps)?;
        seccompiler::apply_filter(&program).map_err(ConfineError::Seccomp)?;
        Ok(Confinement::Full)
    }

    /// The allow-list. Everything else kills the process.
    fn filter() -> Result<BpfProgram, ConfineError> {
        let arch = TargetArch::try_from(std::env::consts::ARCH)
            .map_err(|e| ConfineError::Seccomp(e.into()))?;
        let mut rules: BTreeMap<i64, Vec<SeccompRule>> = [
            libc::SYS_read,
            libc::SYS_write,
            libc::SYS_brk,
            libc::SYS_munmap,
            libc::SYS_mremap,
            libc::SYS_madvise,
            libc::SYS_rt_sigreturn,
            libc::SYS_rt_sigprocmask,
            libc::SYS_sigaltstack,
            libc::SYS_futex,
            libc::SYS_sched_yield,
            libc::SYS_clock_gettime,
            libc::SYS_getrandom,
            libc::SYS_exit,
            libc::SYS_exit_group,
        ]
        .into_iter()
        .map(|nr| (nr, Vec::new()))
        .collect();
        // Memory may be mapped or reprotected, never executable.
        let no_exec = || -> Result<Vec<SeccompRule>, ConfineError> {
            let exec = u64::from(libc::PROT_EXEC.unsigned_abs());
            let cond =
                SeccompCondition::new(2, SeccompCmpArgLen::Dword, SeccompCmpOp::MaskedEq(exec), 0)
                    .map_err(|e| ConfineError::Seccomp(e.into()))?;
            let rule = SeccompRule::new(vec![cond]).map_err(|e| ConfineError::Seccomp(e.into()))?;
            Ok(vec![rule])
        };
        rules.insert(libc::SYS_mmap, no_exec()?);
        rules.insert(libc::SYS_mprotect, no_exec()?);
        let filter = SeccompFilter::new(
            rules,
            SeccompAction::KillProcess,
            SeccompAction::Allow,
            arch,
        )
        .map_err(|e| ConfineError::Seccomp(e.into()))?;
        BpfProgram::try_from(filter).map_err(|e| ConfineError::Seccomp(e.into()))
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
mod imp {
    use super::{Caps, ConfineError, limits};
    use crate::frame::Confinement;

    pub(super) fn apply(caps: Caps) -> Result<Confinement, ConfineError> {
        limits(caps)?;
        Ok(Confinement::ResourceLimitsOnly)
    }
}

#[cfg(not(unix))]
mod imp {
    use super::{Caps, ConfineError};
    use crate::frame::Confinement;

    pub(super) fn apply(_caps: Caps) -> Result<Confinement, ConfineError> {
        Err(ConfineError::Unsupported)
    }
}
