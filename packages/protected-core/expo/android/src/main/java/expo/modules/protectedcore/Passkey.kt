package expo.modules.protectedcore

import android.app.Activity
import androidx.credentials.CreateCredentialResponse
import androidx.credentials.CreatePublicKeyCredentialRequest
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.CreateCredentialCancellationException
import androidx.credentials.exceptions.CreateCredentialException
import androidx.credentials.exceptions.CreateCredentialInterruptedException
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.GetCredentialInterruptedException
import androidx.credentials.exceptions.domerrors.InvalidStateError
import androidx.credentials.exceptions.publickeycredential.CreatePublicKeyCredentialDomException
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.withContext

/**
 * Asks the system for a passkey, or to make one.
 *
 * Android 14 and newer ask by themselves. Below that `androidx.credentials` needs a part of Google Play
 * services, which is no open source and is therefore not brought by this module: without it the answer
 * is `passkey_unsupported`.
 */
internal object Passkey {
  /** `options`: as [PasskeyRequest] gives them. */
  suspend fun ask(options: String, activity: Activity): PasskeyAnswer {
    val option = wellFormed { GetPublicKeyCredentialOption(options) }
    val answer = try {
      answered(activity) { getCredential(activity, GetCredentialRequest(listOf(option))) }
    } catch (_: GetCredentialCancellationException) {
      throw CodeException("passkey_cancelled")
    } catch (_: GetCredentialInterruptedException) {
      throw CodeException("passkey_cancelled")
    } catch (_: GetCredentialException) {
      throw CodeException("passkey_unsupported")
    }
    val passkey = answer.credential as? PublicKeyCredential
      ?: throw CodeException("passkey_unsupported")
    return PasskeyAnswer.asked(passkey.authenticationResponseJson)
  }

  suspend fun make(options: String, activity: Activity): PasskeyAnswer {
    val request = wellFormed { CreatePublicKeyCredentialRequest(options) }
    val answer: CreateCredentialResponse = try {
      answered(activity) { createCredential(activity, request) }
    } catch (_: CreateCredentialCancellationException) {
      throw CodeException("passkey_cancelled")
    } catch (_: CreateCredentialInterruptedException) {
      throw CodeException("passkey_cancelled")
    } catch (error: CreatePublicKeyCredentialDomException) {
      // What WebAuthn calls it when one of `excludeCredentials` is there.
      val isThere = error.domError is InvalidStateError
      throw CodeException(if (isThere) "passkey_exists" else "passkey_unsupported")
    } catch (_: CreateCredentialException) {
      throw CodeException("passkey_unsupported")
    }
    val passkey = answer as? CreatePublicKeyCredentialResponse
      ?: throw CodeException("passkey_unsupported")
    return PasskeyAnswer.made(passkey.registrationResponseJson)
  }

  private fun <T> wellFormed(work: () -> T): T =
    try {
      work()
    } catch (_: IllegalArgumentException) {
      throw CodeException("malformed")
    }

  private suspend fun <T : Any> answered(
    activity: Activity,
    ask: suspend CredentialManager.() -> T,
  ): T = withContext(Dispatchers.Main) {
    val states = (activity as? LifecycleOwner)?.states() ?: flow { awaitCancellation() }
    states.whileThere(MILLIS) { CredentialManager.create(activity).ask() }
      ?: throw CodeException("passkey_cancelled")
  }

  /** The system itself gives those that keep passkeys three seconds before it shows what it has. */
  private const val MILLIS = 20_000L
}
