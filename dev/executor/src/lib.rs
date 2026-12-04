pub mod browser;
pub mod cli;
pub mod config;
pub mod journal;
pub mod paths;
pub mod pm;
pub mod proxy;
pub mod readiness;
pub mod runner;
pub mod state;
pub mod supervisor;
pub mod vite;

pub use cli::{run_command, CliError};
pub use config::{apply_boot_policy, read_config, write_config, write_restart_token, Autostart, BootEdit, ConfigMutator, NormalizedConfig, NormalizedInstance, BLOCKED_BY_POLICY};
pub use pm::{ManagedProcess, ManagedProcessSnapshot, ManagedProcessState, ProcessManager, ProcessManagerOptions};
pub use proxy::{local_url, LocalProxy, LocalProxyOptions};
pub use supervisor::run_supervisor;
