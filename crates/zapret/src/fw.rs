//! Windows Firewall policy snapshot/restore used by the strategy-switch mask
//! («ТЗ переключение стратегий без обрыва»): outgoing traffic is frozen for
//! the ~1–3 s of a winws restart so applications keep their connections.
//!
//! Implemented strictly on `netsh advfirewall` (no extra dependencies); the
//! mask never touches inbound policy. Netsh values are locale-independent
//! (`BlockInbound,AllowOutbound`), so parsing is safe on RU systems too.
//!
//! Safety: every block is paired with a watchdog thread that force-restores
//! the saved policy after `MASK_TIMEOUT_MS` while the process remains alive.

use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::ZapretError;

/// Watchdog timeout: force-restore the policy this many ms after a block.
pub const MASK_TIMEOUT_MS: u64 = 4000;

/// Per-profile firewall policy (`Allow`/`Block` for inbound/outbound).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfilePolicy {
    pub inbound: String,
    pub outbound: String,
}

impl Default for ProfilePolicy {
    fn default() -> Self {
        Self {
            inbound: "Allow".into(),
            outbound: "Allow".into(),
        }
    }
}

/// Full snapshot of the three Windows firewall profiles.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FirewallState {
    pub domain: ProfilePolicy,
    pub private: ProfilePolicy,
    pub public: ProfilePolicy,
}

/// Generational counter: each block bumps it; a watchdog thread only restores
/// if its generation is still current (i.e. no newer block superseded it).
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// Parse `netsh advfirewall show allprofiles` output (state names are
/// locale-independent; section headers are matched case-insensitively in
/// Russian and English).
pub fn parse_state(output: &str) -> FirewallState {
    let mut st = FirewallState::default();
    let mut current: Option<&mut ProfilePolicy> = None;
    for raw in output.lines() {
        let line = raw.trim();
        let low = line.to_lowercase();
        if low.contains("профиль домена") || low.contains("domain profile") {
            current = Some(&mut st.domain);
            continue;
        }
        if low.contains("частный профиль") || low.contains("private profile") {
            current = Some(&mut st.private);
            continue;
        }
        if low.contains("общий профиль")
            || low.contains("общедоступный профиль")
            || low.contains("public profile")
        {
            current = Some(&mut st.public);
            continue;
        }
        if low.contains("политика брандмауэра") || low.contains("firewall policy")
        {
            let Some(policy) = current.as_deref_mut() else {
                continue;
            };
            // Value tokens contain "Inbound"/"Outbound"; ignore the label.
            let value = line
                .split_whitespace()
                .find(|t| t.contains("nbound"))
                .map(|t| t.trim_end_matches(','))
                .unwrap_or("");
            for part in value.split(',') {
                let p = part.trim();
                if p.eq_ignore_ascii_case("AllowInbound") {
                    policy.inbound = "Allow".into();
                } else if p.eq_ignore_ascii_case("BlockInbound") {
                    policy.inbound = "Block".into();
                } else if p.eq_ignore_ascii_case("AllowOutbound") {
                    policy.outbound = "Allow".into();
                } else if p.eq_ignore_ascii_case("BlockOutbound") {
                    policy.outbound = "Block".into();
                }
            }
        }
    }
    st
}

fn netsh() -> Command {
    let mut cmd = Command::new("netsh");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::win::CREATE_NO_WINDOW_FLAG);
    }
    cmd
}

fn run(args: &[&str]) -> Result<(), ZapretError> {
    let out = netsh()
        .args(args)
        .output()
        .map_err(|e| ZapretError::Maintenance(format!("netsh failed: {e}")))?;
    if !out.status.success() {
        return Err(ZapretError::Maintenance(format!(
            "netsh {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr)
        )));
    }
    Ok(())
}

/// Read the current firewall policy of all profiles.
pub fn snapshot() -> Result<FirewallState, ZapretError> {
    #[cfg(windows)]
    {
        let out = netsh()
            .args(["advfirewall", "show", "allprofiles"])
            .output()
            .map_err(|e| ZapretError::Maintenance(format!("netsh show failed: {e}")))?;
        if !out.status.success() {
            return Err(ZapretError::Maintenance(format!(
                "netsh show failed: {}",
                String::from_utf8_lossy(&out.stderr)
            )));
        }
        Ok(parse_state(&String::from_utf8_lossy(&out.stdout)))
    }
    #[cfg(not(windows))]
    {
        Err(ZapretError::WindowsOnly)
    }
}

/// Block ALL outbound traffic (inbound untouched).
pub fn block_outbound() -> Result<(), ZapretError> {
    run(&[
        "advfirewall",
        "set",
        "allprofiles",
        "firewallpolicy",
        "blockoutbound,allowinbound",
    ])
}

/// Restore a previously saved policy profile by profile.
pub fn restore(state: &FirewallState) -> Result<(), ZapretError> {
    for (name, policy) in [
        ("domain", &state.domain),
        ("private", &state.private),
        ("public", &state.public),
    ] {
        run(&[
            "advfirewall",
            "set",
            "profile",
            name,
            "firewallpolicy",
            &format!("{}Outbound,{}Inbound", policy.outbound, policy.inbound),
        ])?;
    }
    Ok(())
}

/// Bump the generation counter so all sleeping watchdogs become no-ops.
pub fn cancel_watchdogs() {
    GENERATION.fetch_add(1, Ordering::SeqCst);
}

/// Spawn the force-restore watchdog for the given snapshot.
pub fn watchdog(state: FirewallState) {
    let gen = GENERATION.load(Ordering::SeqCst) + 1;
    GENERATION.store(gen, Ordering::SeqCst);
    std::thread::Builder::new()
        .name("integra-mask-watchdog".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(MASK_TIMEOUT_MS));
            if GENERATION.load(Ordering::SeqCst) == gen {
                let _ = restore(&state);
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    const RU_OUTPUT: &str = r#"Параметры Профиль домена 
----------------------------------------------------------------------
Состояние                             ВКЛЮЧИТЬ
Политика брандмауэра                  BlockInbound,AllowOutbound
LocalFirewallRules                    Н/Д (только хранилище GPO)
InboundUserNotification               Включить

Параметры Частный профиль 
----------------------------------------------------------------------
Состояние                             ВКЛЮЧИТЬ
Политика брандмауэра                  BlockInbound,AllowOutbound

Параметры Общий профиль 
----------------------------------------------------------------------
Состояние                             ВКЛЮЧИТЬ
Политика брандмауэра                  BlockInbound,BlockOutbound
"#;

    #[test]
    fn parses_ru_output() {
        let st = parse_state(RU_OUTPUT);
        assert_eq!(st.domain.inbound, "Block");
        assert_eq!(st.domain.outbound, "Allow");
        assert_eq!(st.private.inbound, "Block");
        assert_eq!(st.private.outbound, "Allow");
        assert_eq!(st.public.inbound, "Block");
        assert_eq!(st.public.outbound, "Block");
    }

    #[test]
    fn parses_en_output() {
        let out = "Domain Profile\nfirewall policy: BlockInbound,AllowOutbound\nPrivate Profile\nfirewall policy: AllowInbound,BlockOutbound\nPublic Profile\nfirewall policy: AllowInbound,AllowOutbound\n";
        let st = parse_state(out);
        assert_eq!(st.domain.outbound, "Allow");
        assert_eq!(st.private.outbound, "Block");
        assert_eq!(st.public.outbound, "Allow");
    }

    #[test]
    fn empty_output_is_allow_allow() {
        let st = parse_state("");
        assert_eq!(st, FirewallState::default());
    }
}
