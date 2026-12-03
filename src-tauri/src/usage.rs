//! The Mac's CPU and memory readout: what the app itself costs the machine,
//! share of the processor since the last reading and share of the memory.
//! Never the whole machine. Windows has its own in lib.rs.

/// macOS: proc_pid_rusage on our own pid, works inside the App Sandbox.
pub fn read_usage() -> (String, String) {
    use std::sync::Mutex;
    use std::time::Instant;

    static LAST: Mutex<Option<(u64, Instant)>> = Mutex::new(None);

    unsafe {
        let mut info: libc::rusage_info_v2 = std::mem::zeroed();
        let ok = libc::proc_pid_rusage(
            std::process::id() as i32,
            libc::RUSAGE_INFO_V2,
            &mut info as *mut _ as *mut *mut libc::c_void,
        ) == 0;
        if !ok {
            return ("n/a".into(), "n/a".into());
        }

        let busy = info.ri_user_time + info.ri_system_time;
        let now = Instant::now();
        let cores = libc::sysconf(libc::_SC_NPROCESSORS_ONLN).max(1) as f64;

        let cpu = {
            let mut slot = LAST.lock().unwrap();
            let share = match *slot {
                Some((was_busy, was_at)) => {
                    let elapsed = now.duration_since(was_at).as_secs_f64();
                    if elapsed <= 0.0 {
                        0.0
                    } else {
                        let spent = busy.saturating_sub(was_busy) as f64 / 1_000_000_000.0;
                        (spent / elapsed / cores * 100.0).clamp(0.0, 100.0)
                    }
                }
                None => 0.0,
            };
            *slot = Some((busy, now));
            format!("{share:.1}%")
        };

        let ram = match total_memory() {
            Some(total) if total > 0 => {
                format!("{:.1}%", info.ri_phys_footprint as f64 / total as f64 * 100.0)
            }
            _ => "n/a".to_string(),
        };

        (cpu, ram)
    }
}

fn total_memory() -> Option<u64> {
    let mut total: u64 = 0;
    let mut len = std::mem::size_of::<u64>();
    let got = unsafe {
        libc::sysctlbyname(
            b"hw.memsize\0".as_ptr() as *const _,
            &mut total as *mut _ as *mut libc::c_void,
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    } == 0;
    if got {
        Some(total)
    } else {
        None
    }
}
