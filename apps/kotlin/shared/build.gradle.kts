// The shell around the core, on the JVM. Its tests run against a host build
// of the core, which the core's build makes first.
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
    api("hqchat:hqchatcore")
    api(libs.coroutines.core)
    api(libs.okhttp)
    testImplementation(libs.kotlin.test.junit)
    testImplementation(libs.okhttp.mockwebserver)
    testImplementation(libs.okhttp.tls)
}

val hostCore = rootDir.resolve("../../core/target/kotlin-host/release").path

tasks.test {
    dependsOn(gradle.includedBuild("HQChatCore").task(":hqchatcore:buildHostCore"))
    systemProperty("jna.library.path", hostCore)
    // Needs the e2e stack: run by liveTest.
    exclude("hqchat/app/live/**")
}

// The app's store live against the local e2e stack (apps/kotlin/e2e/run-live.sh).
tasks.register<Test>("liveTest") {
    description = "Runs the live scenario against the e2e stack named by TEST_BASE_URL."
    group = "verification"
    testClassesDirs = sourceSets.test.get().output.classesDirs
    classpath = sourceSets.test.get().runtimeClasspath
    dependsOn(gradle.includedBuild("HQChatCore").task(":hqchatcore:buildHostCore"))
    systemProperty("jna.library.path", hostCore)
    include("hqchat/app/live/**")
    outputs.upToDateWhen { false }
    testLogging {
        showStandardStreams = true
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}
