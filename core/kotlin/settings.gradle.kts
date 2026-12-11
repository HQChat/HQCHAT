// The Rust core for the Kotlin apps: the uniffi bindings (hqchatcore, a JVM
// library) and the Android library that adds the core's .so for each ABI
// (hqchatcore-android, the AAR). The bindings and the .so files are written by
// core/hqchat-ffi/build-android.sh; the app includes this build
// (apps/kotlin/settings.gradle.kts). Runs in `nix develop .#android`.
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "HQChatCore"
include(":hqchatcore", ":hqchatcore-android", ":hqchatcore-desktop")
