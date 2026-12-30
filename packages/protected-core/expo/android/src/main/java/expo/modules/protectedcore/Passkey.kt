package expo.modules.protectedcore

import android.app.Activity
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetCredentialResponse
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.GetCredentialInterruptedException
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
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
      withContext(Dispatchers.Main) { answered(activity, GetCredentialRequest(listOf(option))) }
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

  private suspend fun answered(
    activity: Activity,
    request: GetCredentialRequest,
  ): GetCredentialResponse = coroutineScope {
    val answer = async(start = CoroutineStart.UNDISPATCHED) {
      runCatching { CredentialManager.create(activity).getCredential(activity, request) }
    }
    val alone = launch {
      (activity as? LifecycleOwner)?.states()?.untilAlone(MILLIS) ?: awaitCancellation()
    }
    try {
      select<Result<GetCredentialResponse>> {
        answer.onAwait { it }
        alone.onJoin { throw CodeException("passkey_cancelled") }
      }.getOrThrow()
    } finally {
      answer.cancel()
      alone.cancel()
    }
  }

  /** The system itself gives those that keep passkeys three seconds before it shows what it has. */
  private const val MILLIS = 20_000L
}
