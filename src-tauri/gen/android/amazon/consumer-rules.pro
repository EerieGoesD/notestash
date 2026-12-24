# Amazon's SDK answers through reflection and must not be obfuscated.
-dontwarn com.amazon.**
-keep class com.amazon.** { *; }
-keepattributes *Annotation*

# Rust finds the plugin by this name (licensing_android.rs, other_store::init).
-keep class com.eeriegoesd.notestash.amazon.AmazonIapPlugin { *; }
