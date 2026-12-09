plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.chaquopy)
}

val engineStageDir = layout.buildDirectory.dir("generated/engine-python")

// Stage the unmodified engine package so Chaquopy can package it without committing a copy.
val syncEngine by tasks.registering(Sync::class) {
    from("${rootDir}/../engine/srivani_booking") {
        include("**/*.py")
        exclude("**/__pycache__/**")
        into("srivani_booking")
    }
    into(engineStageDir)
}

val engineAssetsDir = layout.buildDirectory.dir("generated/engine-assets")
// The engine's default config ships as an asset so the app can overlay its settings on it
// (Chaquopy only packages the .py files staged above). Nothing is copied into the repo.
val syncEngineConfig by tasks.registering(Sync::class) {
    from("${rootDir}/../engine/srivani-config.json")
    into(engineAssetsDir)
}
android {
    namespace = "com.srivani.booking"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.srivani.booking"
        minSdk = 29
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        ndk {
            abiFilters += listOf("arm64-v8a", "x86_64")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    sourceSets {
        getByName("main") {
            assets.srcDir(engineAssetsDir)
        }
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

chaquopy {
    defaultConfig {
        version = "3.13"
        buildPython("/opt/homebrew/bin/python3.13")
        pip {
            install("httpx")
            install("brotli")
            install("filelock")
            install("tzdata")
        }
    }
    sourceSets {
        getByName("main") {
            srcDir(engineStageDir)
        }
    }
}

tasks.matching { Regex("merge.*PythonSources").matches(it.name) }
    .configureEach { dependsOn(syncEngine) }

tasks.matching { Regex("merge.*Assets").matches(it.name) }
    .configureEach { dependsOn(syncEngineConfig) }
dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.material3)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.androidx.security.crypto)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.org.json)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
}
// Lint reads the generated assets and Python sources too.
tasks.matching { it.name.contains("Lint") || it.name.startsWith("lint") }
    .configureEach { dependsOn(syncEngine, syncEngineConfig) }
