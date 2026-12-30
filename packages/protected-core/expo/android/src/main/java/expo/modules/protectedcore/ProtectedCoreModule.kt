package expo.modules.protectedcore

import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import kotlinx.coroutines.CancellationException

/**
 * Gives calls and answers on, and no key. Every answer is an object: a rejected promise would carry
 * words of the system beside the code.
 */
class ProtectedCoreModule : Module() {
  private class Opened(val account: String, val device: Device)

  private val devices = HashMap<Int, Opened>()
  private var count = 0

  private val context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  private val keys by lazy { Keys(File(context.noBackupFilesDir, "protected-keys")) }

  /** One call after the other. */
  @Synchronized
  private fun answer(work: () -> Map<String, Any>): Map<String, Any> =
    try {
      work()
    } catch (error: CodeException) {
      mapOf("error" to error.code)
    } catch (_: Throwable) {
      mapOf("error" to "internal")
    }

  private fun find(handle: Int) = devices[handle] ?: throw CodeException("internal")

  /** A call that names a passkey asks the system first. Other calls go on while its window is open. */
  private suspend fun call(handle: Int, name: String, input: String): Map<String, Any> {
    var request: PasskeyRequest? = null
    val answered = answer {
      val device = find(handle).device
      request = PasskeyRequest.of(name, input)
      if (request == null) mapOf("answer" to device.call(name, input)) else emptyMap()
    }
    val filled = try {
      Passkey.ask(request ?: return answered, appContext.throwingActivity)
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      return answer { throw error }
    }
    return answer { mapOf("answer" to find(handle).device.call(name, filled)) }
  }

  override fun definition() = ModuleDefinition {
    Name("ProtectedCore")

    AsyncFunction("open") { account: String, input: String, isKept: Boolean, hasRecords: Boolean ->
      answer {
        val key = when {
          isKept && hasRecords -> keys.read(account)
          isKept -> keys.create(account)
          hasRecords -> throw CodeException("keys_unavailable")
          else -> keys.fresh()
        }
        val device = try {
          Device(input, key)
        } finally {
          key.fill(0)
        }
        count += 1
        devices[count] = Opened(account, device)
        mapOf("handle" to count, "answer" to device.id)
      }
    }

    AsyncFunction("call") Coroutine { handle: Int, name: String, input: String ->
      call(handle, name, input)
    }

    AsyncFunction("close") { handle: Int ->
      answer {
        devices.remove(handle)?.device?.close()
        mapOf("answer" to "")
      }
    }

    AsyncFunction("erase") { handle: Int ->
      answer {
        val opened = find(handle)
        devices.remove(handle)
        opened.device.close()
        keys.delete(opened.account)
        mapOf("answer" to "")
      }
    }

    AsyncFunction("storeDirectory") {
      answer {
        val folder = File(context.noBackupFilesDir, "protected")
        if (!folder.isDirectory && !folder.mkdirs()) throw CodeException("internal")
        mapOf("answer" to folder.path)
      }
    }

    OnDestroy {
      answer {
        devices.values.forEach { it.device.close() }
        devices.clear()
        mapOf("answer" to "")
      }
    }
  }
}
