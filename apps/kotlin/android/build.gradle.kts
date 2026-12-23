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
        // CI numbers each build it uploads; Play refuses a code it has seen.
        versionCode = (System.getenv("HQCHAT_VERSION_CODE") ?: "1").toInt()
        versionName = providers.gradleProperty("hqchat.versionName").get()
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
    // The upload key (Play App Signing re-signs for devices), from the
    // environment; without it the release is built unsigned.
    val upload = System.getenv("HQCHAT_UPLOAD_KEYSTORE")?.takeIf { it.isNotEmpty() }
    signingConfigs {
        if (upload != null) {
            create("upload") {
                storeFile = file(upload)
                storePassword = System.getenv("HQCHAT_UPLOAD_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("HQCHAT_UPLOAD_KEY_ALIAS")
                keyPassword = System.getenv("HQCHAT_UPLOAD_KEY_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (upload != null) signingConfig = signingConfigs.getByName("upload")
            ndk { debugSymbolLevel = "SYMBOL_TABLE" }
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
    // The screens, shared with the desktop app (ui/README.md).
    sourceSets {
        getByName("main") { kotlin.srcDir("../ui/src") }
        // The core's media fixtures (JPEGs and short video clips), for the device tests.
        getByName("androidTest") { assets.srcDir("../../../core/hqchat-media-sandbox/tests/fixtures") }
    }
    packaging {
        // The .so stays uncompressed and page-aligned in the APK, as Play's
        // 16 KB page rule needs.
        jniLibs { useLegacyPackaging = false }
    }
}

/**
 * The safety engine's classifier, which the core accepts only by its pinned
 * SHA-256: fetched by nix (native/safety-model) and named by
 * HQCHAT_SAFETY_MODEL in `nix develop .#android`, then shipped as an asset.
 */
abstract class SafetyModel : DefaultTask() {
    @get:Input abstract val source: Property<String>

    @get:OutputDirectory abstract val outputDir: DirectoryProperty

    @TaskAction
    fun install() {
        val model = File(source.get())
        require(source.get().isNotEmpty() && model.isFile) { "HQCHAT_SAFETY_MODEL names no file: build inside `nix develop .#android`" }
        val dir = outputDir.get().asFile.resolve("safety").apply { mkdirs() }
        model.copyTo(dir.resolve("nsfw-mobilenet-v2-224.tflite"), overwrite = true)
    }
}

val safetyModel =
    tasks.register<SafetyModel>("safetyModel") {
        source.set(providers.environmentVariable("HQCHAT_SAFETY_MODEL").orElse(""))
    }

androidComponents {
    onVariants { variant -> variant.sources.assets?.addGeneratedSourceDirectory(safetyModel, SafetyModel::outputDir) }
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
    implementation(libs.media3.exoplayer)
    implementation(libs.media3.ui)
    implementation(libs.media3.transformer)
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
