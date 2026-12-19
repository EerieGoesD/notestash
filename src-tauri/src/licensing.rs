//! The App Store's 7-day free trial on the Mac, iPhone and iPad, then one
//! purchase for lifetime use
//! (app-related/apple/free_trial_model.txt).
//!
//! Two non-consumable in-app purchases:
//!   com.eeriegoesd.notestash.trial   free; "buying" it starts the trial, and its
//!                                 purchase time (kept in the Apple ID) is the
//!                                 trial's start
//!   com.eeriegoesd.notestash.unlock  the paid one-time unlock
//!
//! StoreKit is the source of truth; license.json is only a cache. When the
//! store does not know the products, or cannot be reached, the app stays open
//! (storeReady false), but a way to buy stays on screen. Every other platform
//! is open: Windows is sold through the Microsoft Store.

use serde::Serialize;
use tauri::AppHandle;

/// Shown when the trial is over and a gated command is refused. Same text as
/// TRIAL_ENDED in purchase.tsx.
pub const TRIAL_ENDED: &str = "Your free trial has ended. Buy Notecrate to keep using it.";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub owned: bool,
    pub trial_start_ms: i64,
    pub store_ready: bool,
    pub now_ms: i64,
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod mac {
    use super::Status;
    use serde::{Deserialize, Serialize};
    use tauri::{AppHandle, Manager};
    use tauri_plugin_iap::{IapExt, PurchaseRequest, PurchaseStateValue};

    pub const UNLOCK_ID: &str = "com.eeriegoesd.notestash.unlock";
    pub const TRIAL_ID: &str = "com.eeriegoesd.notestash.trial";
    const INAPP: &str = "inapp";
    /// MUST match TRIAL_DAYS in purchase.tsx.
    const TRIAL_MS: i64 = 7 * 86_400_000;
    pub const STORE_UNREACHABLE: &str =
        "Can't connect to the App Store. Check your internet connection and try again.";

    #[derive(Serialize, Deserialize, Default, Clone)]
    #[serde(rename_all = "camelCase", default)]
    pub struct License {
        pub owned: bool,
        pub trial_start_ms: i64,
        /// trial_now()'s memory: the trial time last saved, and the Mac's
        /// clock at that moment.
        pub last_seen_ms: i64,
        pub last_clock_ms: i64,
    }

    fn cache_path(app: &AppHandle) -> Option<std::path::PathBuf> {
        app.path().app_local_data_dir().ok().map(|d| d.join("license.json"))
    }

    pub fn read_cache(app: &AppHandle) -> License {
        cache_path(app)
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }

    pub fn write_cache(app: &AppHandle, lic: &License) {
        if let Some(p) = cache_path(app) {
            if let Some(dir) = p.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if let Ok(t) = serde_json::to_string(lic) {
                let _ = std::fs::write(p, t);
            }
        }
    }

    fn now_ms() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    /// The time the trial is measured against. It moves forward with the
    /// Mac's clock but ignores the clock going back, and is never earlier than
    /// the trial start Apple recorded (free_trial_model.txt, THE CLOCK TRAP).
    pub fn trial_now(app: &AppHandle, trial_start_ms: i64) -> i64 {
        let mut c = read_cache(app);
        let clock = now_ms();
        let moved = if c.last_seen_ms == 0 {
            clock
        } else {
            c.last_seen_ms + (clock - c.last_clock_ms).max(0)
        };
        let now = moved.max(trial_start_ms);
        if clock < c.last_clock_ms || now > c.last_seen_ms + 60_000 {
            c.last_seen_ms = now;
            c.last_clock_ms = clock;
            write_cache(app, &c);
        }
        now
    }

    /// True only when the store answered about a product it actually has.
    pub async fn store_ready(app: &AppHandle) -> bool {
        matches!(
            app.iap().get_products(vec![UNLOCK_ID.to_string()], INAPP.to_string()).await,
            Ok(resp) if resp.products.iter().any(|p| p.product_id == UNLOCK_ID)
        )
    }

    /// Reads ownership and the trial start from StoreKit and updates the cache
    /// in place. None when the store did not answer; the cache is then left
    /// alone, so a paying user is never overwritten with "nothing bought".
    pub async fn refresh(app: &AppHandle) -> Option<License> {
        let unlock = app
            .iap()
            .get_product_status(UNLOCK_ID.to_string(), INAPP.to_string())
            .await
            .ok()?;
        let trial = app
            .iap()
            .get_product_status(TRIAL_ID.to_string(), INAPP.to_string())
            .await
            .ok()?;
        let mut lic = read_cache(app);
        lic.owned = unlock.is_owned && unlock.purchase_state != Some(PurchaseStateValue::Canceled);
        lic.trial_start_ms = if trial.is_owned { trial.purchase_time.unwrap_or(0) } else { 0 };
        write_cache(app, &lic);
        Some(lic)
    }

    pub async fn status(app: &AppHandle) -> Status {
        if store_ready(app).await {
            if let Some(lic) = refresh(app).await {
                let now = trial_now(app, lic.trial_start_ms);
                return Status { owned: lic.owned, trial_start_ms: lic.trial_start_ms, store_ready: true, now_ms: now };
            }
        }
        // The store is silent: the cached values, and the page stays open.
        let lic = read_cache(app);
        let now = trial_now(app, lic.trial_start_ms);
        Status { owned: false, trial_start_ms: lic.trial_start_ms, store_ready: false, now_ms: now }
    }

    pub async fn price(app: &AppHandle) -> String {
        match app.iap().get_products(vec![UNLOCK_ID.to_string()], INAPP.to_string()).await {
            Ok(resp) => resp
                .products
                .into_iter()
                .find(|p| p.product_id == UNLOCK_ID)
                .and_then(|p| p.formatted_price)
                .unwrap_or_default(),
            Err(_) => String::new(),
        }
    }

    fn request(id: &str) -> PurchaseRequest {
        PurchaseRequest { product_id: id.to_string(), product_type: INAPP.to_string(), options: None }
    }

    pub async fn start_trial(app: &AppHandle) -> Result<i64, String> {
        let p = app.iap().purchase(request(TRIAL_ID)).await.map_err(|e| e.to_string())?;
        let lic = refresh(app).await.ok_or_else(|| STORE_UNREACHABLE.to_string())?;
        let start = if lic.trial_start_ms > 0 { lic.trial_start_ms } else { p.purchase_time };
        let mut c = read_cache(app);
        c.trial_start_ms = start;
        write_cache(app, &c);
        Ok(start)
    }

    pub async fn buy(app: &AppHandle) -> Result<bool, String> {
        app.iap().purchase(request(UNLOCK_ID)).await.map_err(|e| e.to_string())?;
        let lic = refresh(app).await.ok_or_else(|| STORE_UNREACHABLE.to_string())?;
        Ok(lic.owned)
    }

    /// Ownership and the trial start both come back from Apple, so a deleted
    /// or edited cache cannot hand out a fresh trial or a free unlock.
    pub async fn restore(app: &AppHandle) -> Result<(), String> {
        app.iap().restore_purchases(INAPP.to_string()).await.map_err(|e| e.to_string())?;
        refresh(app).await.ok_or_else(|| STORE_UNREACHABLE.to_string())?;
        Ok(())
    }

    /// True when the user may use the app. Blocked only once a STARTED trial
    /// has run out and nothing is bought. Open while the store is silent.
    pub async fn has_access(app: &AppHandle) -> bool {
        if !store_ready(app).await {
            return true;
        }
        let lic = match refresh(app).await {
            Some(l) => l,
            None => return true,
        };
        if lic.owned {
            return true;
        }
        !(lic.trial_start_ms > 0 && trial_now(app, lic.trial_start_ms) >= lic.trial_start_ms + TRIAL_MS)
    }
}

/// The trial gate for every command that saves, imports or exports.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub async fn has_access(app: &AppHandle) -> bool {
    mac::has_access(app).await
}
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub async fn has_access(_app: &AppHandle) -> bool {
    true
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
const NOT_STORE: &str = "Purchases only work in the App Store version of NoteStash.";

#[tauri::command]
pub async fn iap_status(app: AppHandle) -> Status {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        mac::status(&app).await
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        let _ = app;
        Status { owned: false, trial_start_ms: 0, store_ready: false, now_ms: 0 }
    }
}

#[tauri::command]
pub async fn iap_price(app: AppHandle) -> String {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        mac::price(&app).await
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        let _ = app;
        String::new()
    }
}

#[tauri::command]
pub async fn iap_start_trial(app: AppHandle) -> Result<i64, String> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        mac::start_trial(&app).await
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        let _ = app;
        Err(NOT_STORE.to_string())
    }
}

#[tauri::command]
pub async fn iap_buy(app: AppHandle) -> Result<bool, String> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        mac::buy(&app).await
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        let _ = app;
        Err(NOT_STORE.to_string())
    }
}

#[tauri::command]
pub async fn iap_restore(app: AppHandle) -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        mac::restore(&app).await
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        let _ = app;
        Err(NOT_STORE.to_string())
    }
}
