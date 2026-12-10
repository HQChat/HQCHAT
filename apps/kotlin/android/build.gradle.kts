// The Android app. Android 12+ (API 31: ECDH inside the Keystore), arm64 and
// the x86_64 emulator; the core's .so comes in the AAR.
plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "hqchat.app.android"
    compileSdk = 36
    defaultConfig {
        // The Apple app's id, lower-cased as Android's convention has it. Fixed
        // for good once the first build reaches Play.
        applicationId = "martin.rougeron.dissqus"
        minSdk = 31
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
        // FCM's settings for this app (Firebase console › Project settings),
        // from Gradle properties or the environment; empty leaves FCM off and the
        // keep-connected service as the only way to be reached.
        for (name in listOf("APP_ID", "API_KEY", "PROJECT_ID", "SENDER_ID")) {
            val value = (project.findProperty("hqchat.firebase.${name.lowercase()}") as String?) ?: System.getenv("HQCHAT_FIREBASE_$name") ?: ""
            require(value.all { it.isLetterOrDigit() || it in "-_:." }) { "bad Firebase $name" }
            buildConfigField("String", "FIREBASE_$name", "\"$value\"")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    packaging {
        // The .so stays uncompressed and page-aligned in the APK, as Play's
        // 16 KB page rule needs.
        jniLibs { useLegacyPackaging = false }
    }
}

kotlin {
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }
}

dependencies {
    implementation(project(":shared")) { exclude(group = "net.java.dev.jna") }
    implementation("hqchat:hqchatcore-android")
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.activity.compose)
    implementation(libs.coroutines.android)
    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.messaging)

    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.compose.ui.test.junit4)
    androidTestImplementation(libs.kotlin.test.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.rules)
    debugImplementation(libs.compose.ui.test.manifest)
}
