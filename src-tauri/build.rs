fn main() {
    // NOTESTASH_STORE=huawei builds the AppGallery version: HUAWEI IAP and a
    // 7-day trial instead of Google Play's purchase and 15 days
    // (src/licensing_android.rs). The Gradle files read the same variable.
    println!("cargo::rustc-check-cfg=cfg(huawei)");
    println!("cargo:rerun-if-env-changed=NOTESTASH_STORE");
    if std::env::var("NOTESTASH_STORE").as_deref() == Ok("huawei") {
        println!("cargo:rustc-cfg=huawei");
    }
    tauri_build::build()
}
