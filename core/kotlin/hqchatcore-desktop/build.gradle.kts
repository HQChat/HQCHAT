// The desktop vault's bindings, as a JVM library on top of the core's. The
// desktop app loads one library, hqchat_desktop, for both. Its tests run on
// the host JVM against the host build (core/hqchat-desktop/build-host.sh),
// which the test task builds first.
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.kotlin.jvm)
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
}

dependencies {
    api(project(":hqchatcore"))
    implementation(libs.jna)
    testImplementation(libs.kotlin.test.junit)
}

val core = rootDir.resolve("..")
val hostTarget = core.resolve("target/kotlin-host")

val buildHostDesktop by tasks.registering(Exec::class) {
    description = "Builds the desktop core for this machine, for the JVM tests."
    workingDir = core
    commandLine("cargo", "build", "--locked", "--release", "-p", "hqchat-desktop", "--lib", "--target-dir", hostTarget.path)
}

tasks.test {
    dependsOn(buildHostDesktop)
    systemProperty("jna.library.path", hostTarget.resolve("release").path)
    // The core's bindings load the desktop library, which carries them.
    systemProperty("uniffi.component.hqchat_ffi.libraryOverride", "hqchat_desktop")
    outputs.upToDateWhen { false }
}
