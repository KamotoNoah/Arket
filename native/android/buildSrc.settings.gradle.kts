// The Kotlin DSL plugin lives on the Plugin Portal. Resolve its Kotlin
// dependencies from Central first, independently of app repositories.
pluginManagement {
    repositories {
        mavenCentral {
            content { includeGroup("org.jetbrains.kotlin") }
        }
        gradlePluginPortal()
    }
}
