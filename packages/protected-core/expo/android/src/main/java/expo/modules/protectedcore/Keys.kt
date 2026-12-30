package expo.modules.protectedcore

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.security.SecureRandom
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The keys of the records, one for each account. Each lies in a file that no backup takes, wrapped by a
 * key of the Android Keystore, which does not give it out.
 */
internal class Keys(private val folder: File) {
  private val store by lazy { KeyStore.getInstance(KEYSTORE).apply { load(null) } }

  fun fresh(): ByteArray = ByteArray(32).also { SecureRandom().nextBytes(it) }

  /** Says `state_damaged` only when the key is lost for good: any other failure may pass. */
  fun read(account: String): ByteArray {
    val file = fileOf(account)
    if (!file.exists()) throw CodeException("state_damaged")
    return reached {
      val wrap = store.getKey(aliasOf(account), null) as SecretKey?
        ?: throw CodeException("state_damaged")
      val kept = file.readBytes()
      if (kept.size != IV + 32 + TAG) throw CodeException("state_damaged")
      try {
        val cipher = Cipher.getInstance(CIPHER)
        cipher.init(Cipher.DECRYPT_MODE, wrap, GCMParameterSpec(TAG * 8, kept, 0, IV))
        cipher.updateAAD(account.toByteArray())
        cipher.doFinal(kept, IV, kept.size - IV)
      } catch (_: AEADBadTagException) {
        throw CodeException("state_damaged")
      } catch (_: KeyPermanentlyInvalidatedException) {
        throw CodeException("state_damaged")
      }
    }
  }

  private fun <T> reached(work: () -> T): T =
    try {
      work()
    } catch (_: GeneralSecurityException) {
      throw CodeException("keys_unavailable")
    } catch (_: ProviderException) {
      throw CodeException("keys_unavailable")
    } catch (_: IOException) {
      throw CodeException("keys_unavailable")
    }

  fun create(account: String): ByteArray {
    delete(account)
    val key = fresh()
    reached {
      val spec = KeyGenParameterSpec.Builder(
        aliasOf(account),
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
      )
        .setKeySize(256)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .build()
      val maker = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
      maker.init(spec)
      val cipher = Cipher.getInstance(CIPHER)
      cipher.init(Cipher.ENCRYPT_MODE, maker.generateKey())
      cipher.updateAAD(account.toByteArray())
      val sealed = cipher.doFinal(key)
      check(cipher.iv.size == IV)
      folder.mkdirs()
      // Whole or not at all.
      val new = File(folder, "$account.new")
      new.outputStream().use {
        it.write(cipher.iv + sealed)
        it.fd.sync()
      }
      if (!new.renameTo(fileOf(account))) throw CodeException("keys_unavailable")
    }
    return key
  }

  fun delete(account: String) {
    val file = fileOf(account)
    reached { store.deleteEntry(aliasOf(account)) }
    if (file.exists() && !file.delete()) throw CodeException("keys_unavailable")
  }

  private fun aliasOf(account: String) = "protected-core/$account"

  private fun fileOf(account: String): File {
    // It becomes the name of a file.
    if (!ID.matches(account)) throw CodeException("malformed")
    return File(folder, "$account.key")
  }

  private companion object {
    const val KEYSTORE = "AndroidKeyStore"
    const val CIPHER = "AES/GCM/NoPadding"
    const val IV = 12
    const val TAG = 16
    val ID = Regex("[0-9a-f-]{36}")
  }
}
