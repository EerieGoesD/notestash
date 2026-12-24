// The free trial, then one purchase for lifetime use, in the Google Play build.
//
// Android (Google Play): 15 days. Play has a minimum price for every one-time
// product, so there is no free item to hang the start date on, and a date kept
// on the phone is gone after a reinstall or "Clear data". So it lives on the
// EERIE Worker (eerie-cloud-sync, /trial/notestash), keyed by a SHA-256
// of the phone's Android ID salted with the app's name. The Android ID itself
// never leaves the phone. Offline, the gate judges from the last answers it
// kept, with "now" never earlier than the latest time it has seen, so winding
// the clock back buys nothing (app_related/android/google_app_billing_models.txt).
//
// This file is the Android build's licensing module (lib.rs picks it with
// #[path]); the Mac App Store's is licensing.rs.

#[cfg(target_os = "android")]
use std::path::PathBuf;

#[cfg(target_os = "android")]
use serde::Deserialize;
use serde::Serialize;
use tauri::AppHandle;

// The same words are tested for in src/android.tsx ("free trial has ended").
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub const TRIAL_ENDED: &str = "Your free trial has ended. Buy NoteStash to keep using it.";

#[cfg(not(target_os = "android"))]
const NOT_STORE_BUILD: &str = "Purchases only work in the Google Play version of NoteStash.";

#[cfg(target_os = "android")]
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub owned: bool,
    // Paid with a method that clears later. Not owned until Play says so.
    pub pending: bool,
    pub trial_start_ms: i64,
    // The clock the page counts the days left on: the Worker's, so setting the
    // phone's clock back shows nothing it should not.
    pub now_ms: i64,
    // Play and the Worker answered just now about a product Play actually has.
    pub store_ready: bool,
    // Test builds only: Play answered that the product does not exist yet. The
    // one state the page leaves open; the Play build never reports it.
    pub setup: bool,
}

#[cfg(target_os = "android")]
fn license_file(app: &AppHandle) -> PathBuf {
    crate::data_dir(app).join("license.json")
}

#[cfg(target_os = "android")]
fn read_license(app: &AppHandle) -> License {
    std::fs::read(license_file(app))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

// Best-effort: a cache that fails to write costs a round trip on the next
// launch, nothing more.
#[cfg(target_os = "android")]
fn write_license(app: &AppHandle, lic: &License) {
    if let Ok(json) = serde_json::to_vec_pretty(lic) {
        let _ = std::fs::write(license_file(app), json);
    }
}

// ═════════════════════════════════════════════════════════════════
// Android
// ═════════════════════════════════════════════════════════════════

#[cfg(target_os = "android")]
mod play {
    use super::*;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    // Must match the product ID created in Play Console exactly.
    #[cfg_attr(any(huawei, amazon), allow(dead_code))]
    pub const UNLOCK_ID: &str = "com.eeriegoesd.notestash.unlock";
    // A one-time product; the plugin calls that type "inapp".
    #[cfg_attr(any(huawei, amazon), allow(dead_code))]
    pub const INAPP: &str = "inapp";
    // Where the trial's start date lives. The last part is this app's name there.
    const TRIAL_URL: &str = "https://eerie-apps-sync.eeriegoesd.workers.dev/trial/notestash";
    // Trial length in ms. MUST match TRIAL_DAYS in src/android.tsx. 15 days, so it
    // outlasts Google's 14-day closed test.
    #[cfg(not(any(huawei, amazon)))]
    const TRIAL_MS: i64 = 15 * 86_400_000;
    // The AppGallery build (NOTESTASH_STORE=huawei, see build.rs): 7 days. It
    // keeps the trial and the cache exactly as here and swaps only the store
    // calls (store_owned, product_known, price, buy and restore) for HUAWEI
    // IAP (mod huawei, at the end, and gen/android/huawei/HuaweiIapPlugin.kt).
    #[cfg(any(huawei, amazon))]
    const TRIAL_MS: i64 = 7 * 86_400_000;
    // How long one answer from Play and the Worker is trusted before the gate
    // asks again. Launch and every return to the app ask anyway.
    const FRESH: Duration = Duration::from_secs(10 * 60);
    // The same string is defined in src/android.tsx; keep the two identical.
    #[cfg(not(any(huawei, amazon)))]
    pub const STORE_UNREACHABLE: &str =
        "Can't connect to Google Play. Check your internet connection and try again.";
    #[cfg(huawei)]
    pub const STORE_UNREACHABLE: &str =
        "Can't connect to AppGallery. Check your internet connection and try again.";
    #[cfg(amazon)]
    pub const STORE_UNREACHABLE: &str =
        "Can't connect to the Amazon Appstore. Check your internet connection and try again.";

    #[derive(Clone, Copy, Default, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase", default)]
    pub struct License {
        pub owned: bool,
        // 0 means the trial has never been started.
        pub trial_start_ms: i64,
        // The latest time ever seen: the Worker's clock when it last answered,
        // or the phone's clock offline if that is later.
        pub max_seen_ms: i64,
    }

    // What one look at Play and the Worker found.
    pub enum Reach {
        Online(Verified),
        // Play answered: the product does not exist yet. Test builds only.
        Setup,
        // Play or the Worker could not be reached.
        Offline,
    }

    // The one rule, online or off: owned, or the trial not started yet (the
    // start screen covers the app then), or started less than 15 days ago.
    pub fn allowed(owned: bool, trial_start_ms: i64, now: i64) -> bool {
        owned || trial_start_ms == 0 || now < trial_start_ms + TRIAL_MS
    }

    #[derive(Clone, Copy)]
    pub struct Verified {
        pub owned: bool,
        pub pending: bool,
        pub trial_start_ms: i64,
        pub server_now_ms: i64,
        pub at: Instant,
    }

    pub static LAST: Mutex<Option<Verified>> = Mutex::new(None);

    // The Worker's clock now: what it said, plus the time since on a timer the
    // phone's clock setting cannot move.
    pub fn server_now(v: &Verified) -> i64 {
        v.server_now_ms + v.at.elapsed().as_millis() as i64
    }

    // Settings.Secure.ANDROID_ID, read through JNI on the activity's thread.
    // Since Android 8 it is one value per signing key, user and phone, kept
    // through reinstalls and "Clear data", new only after a factory reset.
    fn android_id(app: &AppHandle) -> Option<String> {
        use jni::objects::{JString, JValue};
        use tauri::Manager;

        let (tx, rx) = std::sync::mpsc::channel();
        app.get_webview_window("main")?
            .with_webview(move |platform| {
                platform.jni_handle().exec(move |env, activity, _webview| {
                    let mut read = || -> jni::errors::Result<String> {
                        let resolver = env
                            .call_method(activity, "getContentResolver", "()Landroid/content/ContentResolver;", &[])?
                            .l()?;
                        let name = env.new_string("android_id")?;
                        let value = env
                            .call_static_method(
                                "android/provider/Settings$Secure",
                                "getString",
                                "(Landroid/content/ContentResolver;Ljava/lang/String;)Ljava/lang/String;",
                                &[JValue::Object(&resolver), JValue::Object(&name)],
                            )?
                            .l()?;
                        if value.is_null() {
                            return Ok(String::new());
                        }
                        let value = JString::from(value);
                        let text: String = env.get_string(&value)?.into();
                        Ok(text)
                    };
                    let id = read();
                    if id.is_err() {
                        let _ = env.exception_clear();
                    }
                    let _ = tx.send(id.ok());
                });
            })
            .ok()?;
        rx.recv_timeout(Duration::from_secs(5)).ok().flatten().filter(|id| !id.is_empty())
    }

    // What the Worker gets instead of the Android ID: a SHA-256 of it, salted
    // with the app's name, in hex.
    pub fn device_key(app: &AppHandle) -> Option<String> {
        use sha2::{Digest, Sha256};
        use std::sync::OnceLock;

        static KEY: OnceLock<String> = OnceLock::new();
        if let Some(key) = KEY.get() {
            return Some(key.clone());
        }
        let id = android_id(app)?;
        let digest = Sha256::digest(format!("notestash|{id}").as_bytes());
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        Some(KEY.get_or_init(|| hex).clone())
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct TrialAnswer {
        pub started_at: Option<i64>,
        pub now: i64,
    }

    // GET reads the start date (none yet: null); POST starts the trial, or
    // hands back the first date if it was started before.
    pub async fn trial_server(device: String, start: bool) -> Result<TrialAnswer, String> {
        tauri::async_runtime::spawn_blocking(move || {
            let agent = ureq::Agent::new_with_config(
                ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(6))).build(),
            );
            let mut resp = if start {
                agent
                    .post(TRIAL_URL)
                    .header("content-type", "application/json")
                    .send(format!("{{\"device\":\"{device}\"}}"))
            } else {
                agent.get(format!("{TRIAL_URL}?device={device}")).call()
            }
            .map_err(|e| e.to_string())?;
            let text = resp.body_mut().read_to_string().map_err(|e| e.to_string())?;
            serde_json::from_str::<TrialAnswer>(&text).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    // AppGallery: the plugin checks Huawei's signature on the record, so a
    // true here is a paid unlock. HUAWEI IAP has no pending state here.
    #[cfg(any(huawei, amazon))]
    async fn store_owned(app: &AppHandle) -> Result<(bool, bool), String> {
        let o: super::other_store::Owned = super::other_store::call(app, "owned").await?;
        Ok((o.owned, false))
    }

    // Ask Play about the unlock. Returns (owned, pending).
    #[cfg(not(any(huawei, amazon)))]
    async fn store_owned(app: &AppHandle) -> Result<(bool, bool), String> {
        use tauri_plugin_iap::{IapExt, PurchaseStateValue};

        let status = app
            .iap()
            .get_product_status(UNLOCK_ID.to_string(), INAPP.to_string())
            .await
            .map_err(|e| e.to_string())?;

        // The plugin reports a pending purchase as "owned" too, so the state
        // is what decides.
        let purchased = status.is_owned && status.purchase_state == Some(PurchaseStateValue::Purchased);
        let pending = status.is_owned && status.purchase_state == Some(PurchaseStateValue::Pending);

        // Play refunds a purchase that is never acknowledged. This runs on
        // every launch, so one that cleared while the app was closed is
        // acknowledged the next time it opens.
        if purchased && status.is_acknowledged == Some(false) {
            if let Some(token) = status.purchase_token.clone() {
                let _ = app.iap().acknowledge_purchase(token).await;
            }
        }
        Ok((purchased, pending))
    }

    // Ask the store about the unlock and keep its answer. Returns (owned,
    // pending).
    pub async fn play_owned(app: &AppHandle) -> Result<(bool, bool), String> {
        let (purchased, pending) = store_owned(app).await?;

        let mut lic = read_license(app);
        lic.owned = purchased;
        write_license(app, &lic);
        if let Ok(mut last) = LAST.lock() {
            if let Some(v) = last.as_mut() {
                v.owned = purchased;
                v.pending = pending;
            }
        }
        Ok((purchased, pending))
    }

    // Ask Play and the Worker, cache both answers, and remember when. Writes
    // nothing unless both answered.
    async fn refresh(app: &AppHandle) -> Result<Verified, String> {
        let (owned, pending) = play_owned(app).await?;
        let device = device_key(app).ok_or_else(|| "no device key".to_string())?;
        let trial = trial_server(device, false).await?;

        let v = Verified {
            owned,
            pending,
            trial_start_ms: trial.started_at.unwrap_or(0),
            server_now_ms: trial.now,
            at: Instant::now(),
        };
        // The Worker's clock is the truth for "now", so a clock once set
        // wrongly forward stops counting against the user next time online.
        write_license(app, &License { owned, trial_start_ms: v.trial_start_ms, max_seen_ms: trial.now });
        if let Ok(mut last) = LAST.lock() {
            *last = Some(v);
        }
        Ok(v)
    }

    // Ok(true): Play knows the unlock product. Ok(false): Play answered and
    // does not know it (the setup phase). Err: Play could not be reached.
    #[cfg(any(huawei, amazon))]
    async fn product_known(app: &AppHandle) -> Result<bool, String> {
        let p: super::other_store::Product = super::other_store::call(app, "product").await?;
        Ok(p.known)
    }

    #[cfg(not(any(huawei, amazon)))]
    async fn product_known(app: &AppHandle) -> Result<bool, String> {
        use tauri_plugin_iap::IapExt;
        let resp = app
            .iap()
            .get_products(vec![UNLOCK_ID.to_string()], INAPP.to_string())
            .await
            .map_err(|e| e.to_string())?;
        Ok(resp.products.iter().any(|p| p.product_id == UNLOCK_ID))
    }

    pub async fn evaluate(app: &AppHandle) -> Reach {
        match product_known(app).await {
            Ok(true) => match refresh(app).await {
                Ok(v) => Reach::Online(v),
                Err(_) => Reach::Offline,
            },
            // A test build stays open, since the product may not be in Play
            // Console yet. The Play build does not: a re-signed copy of the
            // app gets this same answer, and opening on it would hand the app
            // to anyone who re-signs it. There it is judged like offline.
            Ok(false) if cfg!(debug_assertions) => Reach::Setup,
            Ok(false) => Reach::Offline,
            Err(_) => Reach::Offline,
        }
    }

    // Offline: the last answers kept, and "now" as the later of the phone's
    // clock and the latest time ever seen. Returns (owned, trial_start_ms, now).
    pub fn offline_view(app: &AppHandle) -> (bool, i64, i64) {
        let mut lic = read_license(app);
        let now = lic.max_seen_ms.max(now_ms());
        if now != lic.max_seen_ms {
            lic.max_seen_ms = now;
            write_license(app, &lic);
        }
        (lic.owned, lic.trial_start_ms, now)
    }

    pub async fn has_access(app: &AppHandle) -> bool {
        let recent = LAST.lock().ok().and_then(|last| *last).filter(|v| v.at.elapsed() < FRESH);
        if let Some(v) = recent {
            return allowed(v.owned, v.trial_start_ms, server_now(&v));
        }
        match evaluate(app).await {
            Reach::Online(v) => allowed(v.owned, v.trial_start_ms, server_now(&v)),
            Reach::Setup => true,
            Reach::Offline => {
                let (owned, start, now) = offline_view(app);
                allowed(owned, start, now)
            }
        }
    }
}

#[cfg(target_os = "android")]
use play::License;

#[cfg(target_os = "android")]
pub async fn has_access(app: &AppHandle) -> bool {
    play::has_access(app).await
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn iap_status(app: AppHandle) -> Result<Status, String> {
    use play::Reach;
    Ok(match play::evaluate(&app).await {
        Reach::Online(v) => Status {
            owned: v.owned,
            pending: v.pending,
            trial_start_ms: v.trial_start_ms,
            now_ms: play::server_now(&v),
            store_ready: true,
            setup: false,
        },
        // Nobody can have bought a product that does not exist yet.
        Reach::Setup => Status {
            owned: false,
            pending: false,
            trial_start_ms: 0,
            now_ms: now_ms(),
            store_ready: false,
            setup: true,
        },
        // The kept answers, judged exactly as online ones are.
        Reach::Offline => {
            let (owned, trial_start_ms, now_ms) = play::offline_view(&app);
            Status { owned, pending: false, trial_start_ms, now_ms, store_ready: false, setup: false }
        }
    })
}

// The AppGallery build: the price as AppGallery formats it for this HUAWEI
// ID's country.
#[cfg(all(target_os = "android", any(huawei, amazon)))]
#[tauri::command]
pub async fn iap_price(app: AppHandle) -> Result<String, String> {
    Ok(match other_store::call::<other_store::Product>(&app, "product").await {
        Ok(p) => p.price,
        Err(_) => String::new(),
    })
}

#[cfg(all(target_os = "android", not(any(huawei, amazon))))]
#[tauri::command]
pub async fn iap_price(app: AppHandle) -> Result<String, String> {
    use tauri_plugin_iap::IapExt;
    let resp = app
        .iap()
        .get_products(vec![play::UNLOCK_ID.to_string()], play::INAPP.to_string())
        .await
        .map_err(|e| e.to_string())?;
    Ok(resp
        .products
        .into_iter()
        .find(|p| p.product_id == play::UNLOCK_ID)
        .and_then(|p| p.formatted_price)
        .unwrap_or_default())
}

// Starts the trial on the Worker, the first time. If this phone started one
// before, the Worker hands back that first date instead, so tapping "Start
// Free Trial" again never buys more days.
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn iap_start_trial(app: AppHandle) -> Result<i64, String> {
    let device = play::device_key(&app).ok_or_else(|| play::STORE_UNREACHABLE.to_string())?;
    let answer = play::trial_server(device, true)
        .await
        .map_err(|_| play::STORE_UNREACHABLE.to_string())?;
    let start = answer.started_at.unwrap_or(answer.now);

    let mut lic = read_license(&app);
    lic.trial_start_ms = start;
    lic.max_seen_ms = answer.now;
    write_license(&app, &lic);
    if let Ok(mut last) = play::LAST.lock() {
        if let Some(v) = last.as_mut() {
            v.trial_start_ms = start;
            v.server_now_ms = answer.now;
            v.at = std::time::Instant::now();
        }
    }
    Ok(start)
}

// Opens Play's purchase sheet. Resolves once Play reports the purchase as
// paid; a cancel comes back as an error. A pending purchase never resolves
// here: the page looks again when the app comes back to the front.
// Opens Play's purchase sheet. Resolves once Play reports the purchase as
// paid; a cancel comes back as an error. A pending purchase never resolves
// here: the page looks again when the app comes back to the front.
// The AppGallery build: AppGallery's checkout, signing in to a HUAWEI ID
// first if needed. A cancel comes back as an error with "cancel" in it.
#[cfg(all(target_os = "android", any(huawei, amazon)))]
#[tauri::command]
pub async fn iap_buy(app: AppHandle) -> Result<bool, String> {
    let o: other_store::Owned = other_store::call(&app, "buy").await?;
    let mut lic = read_license(&app);
    lic.owned = o.owned;
    write_license(&app, &lic);
    if let Ok(mut last) = play::LAST.lock() {
        if let Some(v) = last.as_mut() {
            v.owned = o.owned;
            v.pending = false;
        }
    }
    Ok(o.owned)
}

#[cfg(all(target_os = "android", not(any(huawei, amazon))))]
#[tauri::command]
pub async fn iap_buy(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_iap::{IapExt, PurchaseRequest};
    let bought = app
        .iap()
        .purchase(PurchaseRequest {
            product_id: play::UNLOCK_ID.to_string(),
            product_type: play::INAPP.to_string(),
            options: None,
        })
        .await
        .map_err(|e| e.to_string())?;
    if !bought.is_acknowledged {
        let _ = app.iap().acknowledge_purchase(bought.purchase_token.clone()).await;
    }
    let (owned, _) = play::play_owned(&app).await.map_err(|_| play::STORE_UNREACHABLE.to_string())?;
    Ok(owned)
}

// For a reinstall or a new phone. The answer comes from Play, so editing
// license.json cannot make "owned" true, and no answer is an error.
// For a reinstall or a new phone. The answer comes from Play, so editing
// license.json cannot make "owned" true, and no answer is an error.
// The AppGallery build: AppGallery's own record for this HUAWEI ID.
#[cfg(all(target_os = "android", any(huawei, amazon)))]
#[tauri::command]
pub async fn iap_restore(app: AppHandle) -> Result<bool, String> {
    let (owned, _) = play::play_owned(&app).await.map_err(|_| play::STORE_UNREACHABLE.to_string())?;
    Ok(owned)
}

#[cfg(all(target_os = "android", not(any(huawei, amazon))))]
#[tauri::command]
pub async fn iap_restore(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_iap::IapExt;
    app.iap()
        .restore_purchases(play::INAPP.to_string())
        .await
        .map_err(|_| play::STORE_UNREACHABLE.to_string())?;
    let (owned, _) = play::play_owned(&app).await.map_err(|_| play::STORE_UNREACHABLE.to_string())?;
    Ok(owned)
}

// ═════════════════════════════════════════════════════════════════
// Windows and anywhere else: no store, no gate
// ═════════════════════════════════════════════════════════════════

#[cfg(not(target_os = "android"))]
pub async fn has_access(_app: &AppHandle) -> bool {
    true
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn iap_status(app: AppHandle) -> Result<Status, String> {
    let _ = &app;
    Ok(Status { owned: true, pending: false, trial_start_ms: 0, now_ms: 0, store_ready: false, setup: false })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn iap_price(app: AppHandle) -> Result<String, String> {
    let _ = &app;
    Ok(String::new())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn iap_start_trial(app: AppHandle) -> Result<i64, String> {
    let _ = &app;
    Err(NOT_STORE_BUILD.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn iap_buy(app: AppHandle) -> Result<bool, String> {
    let _ = &app;
    Err(NOT_STORE_BUILD.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn iap_restore(app: AppHandle) -> Result<bool, String> {
    let _ = &app;
    Err(NOT_STORE_BUILD.to_string())
}

/// The AppGallery build's link to HUAWEI IAP: the Kotlin plugin in
/// gen/android/huawei (HuaweiIapPlugin.kt), which only exists in that build.
#[cfg(all(target_os = "android", any(huawei, amazon)))]
pub mod other_store {
    use serde::de::DeserializeOwned;
    use serde::Deserialize;
    use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
    use tauri::{AppHandle, Manager, Wry};

    struct Iap(PluginHandle<Wry>);

    #[derive(Deserialize)]
    pub struct Owned {
        pub owned: bool,
    }

    #[derive(Deserialize)]
    pub struct Product {
        pub known: bool,
        #[serde(default)]
        pub price: String,
    }

    pub fn init() -> TauriPlugin<Wry> {
        Builder::new(if cfg!(amazon) { "amazon-iap" } else { "huawei-iap" })
            // Tells the page it is the AppGallery build (src/android.tsx,
            // IS_HUAWEI): its 7-day trial and AppGallery's name in the text.
            .js_init_script(if cfg!(amazon) {
                "window.__NS_STORE__ = 'amazon';"
            } else {
                "window.__NS_STORE__ = 'huawei';"
            })
            .setup(|app, api| {
                #[cfg(huawei)]
                let handle = api.register_android_plugin(
                    "com.eeriegoesd.notestash.huawei",
                    "HuaweiIapPlugin",
                )?;
                // gen/android/amazon (AmazonIapPlugin.kt): the same three calls.
                #[cfg(amazon)]
                let handle = api.register_android_plugin(
                    "com.eeriegoesd.notestash.amazon",
                    "AmazonIapPlugin",
                )?;
                app.manage(Iap(handle));
                Ok(())
            })
            .build()
    }

    pub async fn call<T: DeserializeOwned>(app: &AppHandle, command: &str) -> Result<T, String> {
        let handle = app.state::<Iap>().0.clone();
        handle
            .run_mobile_plugin_async::<T>(command, serde_json::json!({}))
            .await
            .map_err(|e| e.to_string())
    }
}
