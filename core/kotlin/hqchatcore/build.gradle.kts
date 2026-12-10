// The uniffi bindings, as a JVM library. Its tests run them on the host JVM
// against a host build of the core, which the test task builds first.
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
    implementation(libs.jna)
    testImplementation(libs.kotlin.test.junit)
}

val core = rootDir.resolve("..")
val hostTarget = core.resolve("target/kotlin-host")

val buildHostCore by tasks.registering(Exec::class) {
    description = "Builds the core's library for this machine, for the JVM tests."
    workingDir = core
    commandLine("cargo", "build", "--locked", "--release", "-p", "hqchat-ffi", "--lib", "--target-dir", hostTarget.path)
}

tasks.test {
    dependsOn(buildHostCore)
    systemProperty("jna.library.path", hostTarget.resolve("release").path)
    // Every run, the core may have changed under the same Kotlin.
    outputs.upToDateWhen { false }
}
