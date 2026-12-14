// The Kotlin app (Android now; the desktop target joins in phase 6):
//   shared   the shell around the core: the effect loop, the file store, the
//            transports, the view models; plain JVM, tested on the host
//   android  the Android app: Compose UI, the Keystore vault, FCM
// The core comes from the included build core/kotlin (its bindings and AAR),
// built first by core/hqchat-ffi/build-android.sh. Runs in `nix develop .#android`.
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

rootProject.name = "HQChat"
includeBuild("../../core/kotlin") { name = "HQChatCore" }
include(":shared", ":android")
