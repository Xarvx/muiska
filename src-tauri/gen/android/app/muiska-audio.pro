# NewPipeExtractor y Rhino (lo usa para desofuscar las firmas de YouTube) cargan clases
# por reflexión: se conservan enteros.
-keep class org.schabi.newpipe.extractor.** { *; }
-keep class org.mozilla.javascript.** { *; }
-keep class org.mozilla.classfile.ClassFileWriter
-dontwarn org.mozilla.javascript.**
-dontwarn java.beans.**
-dontwarn javax.script.**
-dontwarn jdk.dynalink.**
-dontwarn org.jsoup.**
-dontwarn com.google.re2j.**
-dontwarn javax.annotation.**
-dontwarn edu.umd.cs.findbugs.annotations.**
-dontwarn org.slf4j.**
# Plugin y servicio propios (los busca Tauri/Android por nombre).
-keep class studio.kxtudios.muiska.MuiskaPlugin { *; }
-keep class studio.kxtudios.muiska.PlaybackService
