// The AAR the Android app links: the bindings, JNA's Android build and the
// core's .so for arm64-v8a and x86_64 (src/main/jniLibs, from
// build-android.sh). Its instrumented tests are the host JVM tests, run on a
// device or emulator against that .so.
plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
}

android {
    namespace = "hqchat.core.android"
    compileSdk = 36
    defaultConfig {
        minSdk = 31
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { aidl = true }
    sourceSets["androidTest"].kotlin.srcDir("../hqchatcore/src/test/kotlin")
    // The media sandbox's device tests decode the core's JPEG fixtures.
    sourceSets["androidTest"].assets.srcDir("../../hqchat-media-sandbox/tests/fixtures")
}

kotlin {
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }
}

dependencies {
    // JNA's jar carries desktop natives; Android takes its AAR.
    api(project(":hqchatcore")) { exclude(group = "net.java.dev.jna") }
    api("${libs.jna.get()}@aar")
    androidTestImplementation(libs.kotlin.test.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.ext.junit)
}
