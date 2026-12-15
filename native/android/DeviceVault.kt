package org.arket.wallet

import android.app.Activity
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.util.Base64
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class DeviceVaultRequest {
    var action: String = ""
    var binding: String = ""
    var key: String? = null
}

// The preference contains only a wrapped vault key. The platform's biometric
// credential and wrapping key never leave Android. No password, phrase or
// payment data enters this owner.
class DeviceVault(private val activity: Activity) {
    private val slot = "arket.biometric.vault.v1"
    private val preferences = activity.getSharedPreferences(slot, Activity.MODE_PRIVATE)
    private var prompting = false
    private var pending: android.os.CancellationSignal? = null
    fun cancel() { pending?.cancel() }

    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private var hardwareUnavailable = false
    private fun canAuthenticate() = if (Build.VERSION.SDK_INT >= 30 && !hardwareUnavailable)
        activity.getSystemService(BiometricManager::class.java)?.canAuthenticate(BIOMETRIC_STRONG)
        else BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE
    private fun supported() = canAuthenticate() == BiometricManager.BIOMETRIC_SUCCESS
    private fun noneEnrolled() = canAuthenticate() == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED
    private fun cipher() = Cipher.getInstance("AES/GCM/NoPadding")
    private fun decode(value: String) = Base64.decode(value, Base64.NO_WRAP)
    private fun encode(value: ByteArray) = Base64.encodeToString(value, Base64.NO_WRAP)

    fun run(invoke: Invoke) = activity.runOnUiThread {
        if (prompting || activity.isFinishing) {
            invoke.reject("Finish the current biometric request first.")
            return@runOnUiThread
        }
        try {
            val request = invoke.parseArgs(DeviceVaultRequest::class.java)
            val binding = request.binding
            check(binding.matches(Regex("[0-9a-f]{120}")))
            val enabled = preferences.getString("binding", null) == binding
            when (request.action) {
                "status" -> invoke.resolve(JSObject().put("available", supported()).put("enabled", enabled).put("noneEnrolled", noneEnrolled()))
                // A device without a strong biometric is enrolled in Android settings,
                // never inside Arket. Nothing is stored by this action.
                "enroll" -> {
                    check(noneEnrolled())
                    activity.startActivity(android.content.Intent(android.provider.Settings.ACTION_BIOMETRIC_ENROLL)
                        .putExtra(android.provider.Settings.EXTRA_BIOMETRIC_AUTHENTICATORS_ALLOWED, BIOMETRIC_STRONG))
                    invoke.resolve()
                }
                "disable" -> {
                    // Delete the hardware key first: even an old ciphertext copy
                    // cannot re-enable a disabled enrollment.
                    if (enabled) {
                        store().deleteEntry(slot)
                        check(preferences.edit().clear().commit())
                    }
                    invoke.resolve()
                }
                "enable", "unlock" -> {
                    check(supported())
                    val enabling = request.action == "enable"
                    if (enabling) {
                        val raw = decode(request.key ?: "")
                        try {
                            check(raw.size == 32)
                            // Explicit password-authorized enrollment can also
                            // replace a key invalidated by biometric enrollment.
                            if (preferences.contains("binding")) check(preferences.edit().clear().commit())
                            store().deleteEntry(slot)
                            val key = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                                init(KeyGenParameterSpec.Builder(slot, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                                    .setKeySize(256)
                                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                                    .setUserAuthenticationRequired(true)
                                    .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
                                    .setInvalidatedByBiometricEnrollment(true)
                                    .build())
                            }.generateKey()
                            val info = SecretKeyFactory.getInstance(key.algorithm, "AndroidKeyStore")
                                .getKeySpec(key, KeyInfo::class.java) as KeyInfo
                            @Suppress("DEPRECATION")
                            if (!info.isInsideSecureHardware || !info.isUserAuthenticationRequirementEnforcedBySecureHardware) {
                                // A strong sensor alone doesn't establish how this key is protected.
                                hardwareUnavailable = true
                                raw.fill(0)
                                store().deleteEntry(slot)
                                invoke.resolve(JSObject().put("hardwareUnavailable", true))
                                return@runOnUiThread
                            }
                            val encrypt = cipher().apply { init(Cipher.ENCRYPT_MODE, key) }
                            prompt(invoke, encrypt, raw) { authorized ->
                                authorized.updateAAD(binding.toByteArray(Charsets.US_ASCII))
                                val wrapped = authorized.doFinal(raw)
                                check(preferences.edit().putString("binding", binding)
                                    .putString("iv", encode(authorized.iv)).putString("wrapped", encode(wrapped)).commit())
                                JSObject()
                            }
                        } catch (e: Exception) {
                            raw.fill(0)
                            throw e
                        }
                    } else {
                        check(enabled && request.key == null)
                        val key = store().getKey(slot, null) as SecretKey
                        val iv = decode(preferences.getString("iv", null) ?: "")
                        val wrapped = decode(preferences.getString("wrapped", null) ?: "")
                        check(iv.size == 12 && wrapped.size == 48)
                        val decrypt = cipher().apply { init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv)) }
                        prompt(invoke, decrypt, null) { authorized ->
                            authorized.updateAAD(binding.toByteArray(Charsets.US_ASCII))
                            val raw = authorized.doFinal(wrapped)
                            try { JSObject().put("key", encode(raw)) } finally { raw.fill(0) }
                        }
                    }
                }
                else -> invoke.reject("Invalid device vault request.")
            }
        } catch (_: Exception) {
            invoke.reject("Biometric access is unavailable. Use your wallet password.")
        }
    }

    private fun prompt(invoke: Invoke, cipher: Cipher, input: ByteArray?, finish: (Cipher) -> JSObject) {
        check(Build.VERSION.SDK_INT >= 30)
        prompting = true
        val cancel = android.os.CancellationSignal()
        pending = cancel
        var awaiting = true
        fun complete(): Boolean {
            if (!awaiting) return false
            awaiting = false
            prompting = false
            pending = null
            return true
        }
        fun declined() {
            if (complete()) {
                input?.fill(0)
                invoke.reject("Biometric access was not confirmed. Use your wallet password.")
            }
        }
        try {
            val prompt = BiometricPrompt.Builder(activity).setTitle("Arket wallet")
                .setAllowedAuthenticators(BIOMETRIC_STRONG)
                .setNegativeButton("Use wallet password", activity.mainExecutor) { _, _ ->
                    declined()
                    cancel.cancel()
                }.build()
            prompt.authenticate(BiometricPrompt.CryptoObject(cipher), cancel, activity.mainExecutor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) = declined()
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        if (cancel.isCanceled) { declined(); return }
                        if (!complete()) return
                        try {
                            invoke.resolve(finish(result.cryptoObject?.cipher ?: error("Missing authorized cipher")))
                        } catch (_: Exception) {
                            invoke.reject("Biometric access is unavailable. Use your wallet password.")
                        } finally {
                            input?.fill(0)
                        }
                    }
                })
        } catch (e: Exception) {
            if (complete()) throw e
        }
    }
}
