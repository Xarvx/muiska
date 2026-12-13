buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:9.5.2")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.10")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
        // NewPipeExtractor se publica en JitPack.
        maven("https://jitpack.io")
    }
}

tasks.register("clean").configure {
    delete("build")
}

