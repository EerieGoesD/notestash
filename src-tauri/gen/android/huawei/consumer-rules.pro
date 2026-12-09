# Huawei's own list ("Configuring Obfuscation Scripts", HUAWEI IAP guide):
# the HMS Core SDK must not be obfuscated. Its "-ignorewarnings" is in
# app-rules.pro: Android Gradle Plugin 9 refuses that option in a library's
# consumer file.
-keepattributes *Annotation*
-keepattributes Exceptions
-keepattributes InnerClasses
-keepattributes Signature
-keepattributes SourceFile,LineNumberTable
-keep class com.huawei.hianalytics.**{*;}
-keep class com.huawei.updatesdk.**{*;}
-keep class com.huawei.hms.**{*;}

# Rust finds the plugin by this name (licensing_android.rs, huawei::init).
-keep class com.eeriegoesd.notestash.huawei.HuaweiIapPlugin { *; }
