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
    testImplementation(libs.kotlin.test.junit)
}

tasks.test {
    dependsOn(gradle.includedBuild("HQChatCore").task(":hqchatcore:buildHostCore"))
    systemProperty("jna.library.path", rootDir.resolve("../../core/target/kotlin-host/release").path)
}
