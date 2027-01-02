plugins {
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.kotlin.jvm) apply false
    alias(libs.plugins.kotlin.android) apply false
}

// Every resolved version is written down (gradle.lockfile in each module) and
// every file is checked against gradle/verification-metadata.xml. After a
// version change: scripts/gradle-lock.sh.
allprojects {
    group = "hqchat"
    dependencyLocking { lockAllConfigurations() }
}
