# R8 for the release build.

# The core's binding (uniffi over JNA) is reached by reflection and by name
# from native code: JNA maps Library interfaces, Structure fields and
# callbacks at run time, and the core calls back into the vault and the
# store. Nothing in it may be renamed or dropped.
-keep class hqchat.core.** { *; }
-keep class com.sun.jna.** { *; }
-keepclassmembers class * extends com.sun.jna.** { public *; }
-dontwarn java.awt.**
-dontwarn com.sun.jna.**

# Stack traces in Play's crash view are deobfuscated from the uploaded
# mapping; line numbers stay, file names go.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
