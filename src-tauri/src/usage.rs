//! The Mac's CPU and memory readout: what the app itself costs the machine,
//! share of the processor since the last reading and share of the memory.
//! Never the whole machine. Windows has its own in lib.rs; iPhone and iPad,
//! Android and the Mac are here.

/// macOS: proc_pid_rusage on our own pid, works inside the App Sandbox.
#[cfg(target_os = "macos")]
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

#[cfg(target_os = "macos")]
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

/// Android: the same two numbers from three libc calls and one line of /proc.
/// getrusage gives the processor time, the resident pages in /proc/self/statm
/// give the memory, sysinfo gives the phone's total memory. All of it reads the
/// app's own process; no permission is involved.
#[cfg(target_os = "android")]
pub fn read_usage() -> (String, String) {
    use std::time::Instant;

    static LAST: std::sync::Mutex<Option<(u64, Instant)>> = std::sync::Mutex::new(None);

    unsafe {
        let mut ru: libc::rusage = std::mem::zeroed();
        let cpu = if libc::getrusage(libc::RUSAGE_SELF, &mut ru) == 0 {
            // timeval is seconds and MICROseconds; both go to nanoseconds.
            let nanos = |t: libc::timeval| {
                t.tv_sec as u64 * 1_000_000_000 + t.tv_usec as u64 * 1_000
            };
            let busy = nanos(ru.ru_utime) + nanos(ru.ru_stime);
            let now = Instant::now();
            let cores = libc::sysconf(libc::_SC_NPROCESSORS_ONLN).max(1) as f64;

            let mut last = LAST.lock().ok();
            let share = match last.as_ref().and_then(|slot| slot.as_ref()) {
                Some((was_busy, was_at)) => {
                    let elapsed = now.duration_since(*was_at).as_secs_f64();
                    if elapsed <= 0.0 {
                        0.0
                    } else {
                        let spent = busy.saturating_sub(*was_busy) as f64 / 1_000_000_000.0;
                        (spent / elapsed / cores * 100.0).clamp(0.0, 100.0)
                    }
                }
                None => 0.0,
            };
            if let Some(slot) = last.as_mut() {
                **slot = Some((busy, now));
            }
            format!("{:.1}%", share)
        } else {
            "n/a".to_string()
        };

        // statm is "size resident shared ..." in pages. The page size comes
        // from the phone: newer ones can run 16 KB pages.
        let page = libc::sysconf(libc::_SC_PAGESIZE).max(1) as u64;
        let resident = std::fs::read_to_string("/proc/self/statm")
            .ok()
            .and_then(|s| s.split_whitespace().nth(1)?.parse::<u64>().ok())
            .map_or(0, |pages| pages * page);

        let mut si: libc::sysinfo = std::mem::zeroed();
        let total = if libc::sysinfo(&mut si) == 0 {
            si.totalram as u64 * (si.mem_unit as u64).max(1)
        } else {
            0
        };

        let ram = if resident > 0 && total > 0 {
            format!("{:.1}%", resident as f64 / total as f64 * 100.0)
        } else {
            "n/a".to_string()
        };

        (cpu, ram)
    }
}

/// iPhone and iPad have no public call that reads both at once (libproc, which
/// the Mac reading uses, is not in the iOS SDK), so the same two numbers come
/// from two: getrusage for the processor time, and the task's own memory
/// footprint, the figure Xcode's memory gauge shows.
#[cfg(target_os = "ios")]
pub fn read_usage() -> (String, String) {
    use std::sync::Mutex;

    // The start of Apple's task_vm_info (mach/task_info.h), up to the
    // footprint, which is revision 1 of the struct. Apple packs it to 4 bytes.
    #[repr(C, packed(4))]
    #[derive(Default)]
    struct TaskVmInfo {
        virtual_size: u64,
        region_count: i32,
        page_size: i32,
        resident_size: u64,
        resident_size_peak: u64,
        device: u64,
        device_peak: u64,
        internal: u64,
        internal_peak: u64,
        external: u64,
        external_peak: u64,
        reusable: u64,
        reusable_peak: u64,
        purgeable_volatile_pmap: u64,
        purgeable_volatile_resident: u64,
        purgeable_volatile_virtual: u64,
        compressed: u64,
        compressed_peak: u64,
        compressed_lifetime: u64,
        phys_footprint: u64,
    }
    const TASK_VM_INFO: libc::task_flavor_t = 22;

    static LAST: Mutex<Option<(u64, std::time::Instant)>> = Mutex::new(None);

    unsafe {
        let mut ru: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut ru) != 0 {
            return ("n/a".to_string(), "n/a".to_string());
        }
        // User time plus system time, in nanoseconds like the Mac reading.
        let nanos =
            |t: libc::timeval| t.tv_sec as u64 * 1_000_000_000 + t.tv_usec as u64 * 1_000;
        let busy = nanos(ru.ru_utime) + nanos(ru.ru_stime);
        let now = std::time::Instant::now();
        let cores = libc::sysconf(libc::_SC_NPROCESSORS_ONLN).max(1) as f64;

        let cpu = {
            let mut slot = LAST.lock().ok();
            let share = match slot.as_ref().and_then(|slot| slot.as_ref()) {
                Some((was_busy, was_at)) => {
                    let elapsed = now.duration_since(*was_at).as_secs_f64();
                    if elapsed <= 0.0 {
                        0.0
                    } else {
                        let spent = busy.saturating_sub(*was_busy) as f64 / 1_000_000_000.0;
                        (spent / elapsed / cores * 100.0).clamp(0.0, 100.0)
                    }
                }
                None => 0.0,
            };
            if let Some(slot) = slot.as_mut() {
                **slot = Some((busy, now));
            }
            format!("{:.1}%", share)
        };

        let mut vm = TaskVmInfo::default();
        let mut count = (std::mem::size_of::<TaskVmInfo>() / std::mem::size_of::<libc::natural_t>())
            as libc::mach_msg_type_number_t;
        #[allow(deprecated)]
        let task = libc::mach_task_self();
        let footprint = if libc::task_info(
            task,
            TASK_VM_INFO,
            &mut vm as *mut TaskVmInfo as libc::task_info_t,
            &mut count,
        ) == libc::KERN_SUCCESS
        {
            vm.phys_footprint
        } else {
            0
        };

        let mut total: u64 = 0;
        let mut len = std::mem::size_of::<u64>();
        let got = libc::sysctlbyname(
            b"hw.memsize\0".as_ptr() as *const _,
            &mut total as *mut _ as *mut libc::c_void,
            &mut len,
            std::ptr::null_mut(),
            0,
        ) == 0;
        let ram = if got && total > 0 && footprint > 0 {
            format!("{:.1}%", footprint as f64 / total as f64 * 100.0)
        } else {
            "n/a".to_string()
        };

        (cpu, ram)
    }
}
