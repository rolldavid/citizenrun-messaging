package expo.modules.protectedcore

import android.app.Activity
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.GetCredentialInterruptedException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Asks the system for a passkey. Its answer goes to the core and to nobody else.
 *
 * Android 14 and newer ask by themselves. Below that `androidx.credentials` needs a part of Google Play
 * services, which is no open source and is therefore not brought by this module: without it the answer
 * is `passkey_unsupported`.
 */
internal object Passkey {
  suspend fun ask(request: PasskeyRequest, activity: Activity): String {
    val option = try {
      GetPublicKeyCredentialOption(request.options)
    } catch (_: IllegalArgumentException) {
      throw CodeException("malformed")
    }
    val answer = try {
      withContext(Dispatchers.Main) {
        CredentialManager.create(activity)
          .getCredential(activity, GetCredentialRequest(listOf(option)))
      }
    } catch (_: GetCredentialCancellationException) {
      throw CodeException("passkey_cancelled")
    } catch (_: GetCredentialInterruptedException) {
      throw CodeException("passkey_cancelled")
    } catch (_: GetCredentialException) {
      throw CodeException("passkey_unsupported")
    }
    val passkey = answer.credential as? PublicKeyCredential
      ?: throw CodeException("passkey_unsupported")
    return request.filled(passkey.authenticationResponseJson)
  }
}
