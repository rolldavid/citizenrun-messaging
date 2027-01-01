package expo.modules.protectedcore

import android.app.Activity
import android.os.SystemClock
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.Executors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Gives calls and answers on, and no key. Every answer is an object: a rejected promise would carry
 * words of the system beside the code.
 */
class ProtectedCoreModule : Module() {
  private class Opened(val account: String, val device: Device)

  private val devices = HashMap<Int, Opened>()
  private var count = 0

  /** Of the line, like the devices. */
  private val secrets = PasskeySecrets()
  private val files by lazy { Files(context.cacheDir) }

  private val context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  private val keys by lazy { Keys(File(context.noBackupFilesDir, "protected-keys")) }

  /** What reaches the Android Keystore. It is another process, and it can hang. */
  private val reach = Limited("protected-core-keys", 15_000)

  /** Everything else, one after the other: the thread Expo gives is that of all modules together. */
  private val thread = Executors.newSingleThreadExecutor { Thread(it, "protected-core") }
  private val line = thread.asCoroutineDispatcher()

  /** Whatever waits in [work], for the keys or for a person, leaves the line to the others. */
  private suspend fun answer(work: suspend () -> Map<String, Any>): Map<String, Any> =
    try {
      withContext(line) { work() }
    } catch (error: CodeException) {
      mapOf("error" to error.code)
    } catch (error: CancellationException) {
      throw error
    } catch (_: Throwable) {
      mapOf("error" to "internal")
    }

  /** Goes on while the phone sleeps, and nobody sets it. */
  private fun now() = SystemClock.elapsedRealtime()

  /** Before its first screen and after its last one the application has nobody to ask. */
  private fun screen(): Activity =
    appContext.currentActivity ?: throw CodeException("passkey_cancelled")

  /** The secret stays here under a name, and JavaScript gets the name. */
  private fun kept(given: PasskeyAnswer, isForChats: Boolean): Map<String, Any> {
    val held = secrets.keep(given, isForChats, now())
    if (held != null) {
      appContext.backgroundCoroutineScope.launch(line) {
        delay(PasskeySecrets.MILLIS + 1_000)
        secrets.clean(now())
      }
    }
    return mapOf("answer" to given.text(held))
  }

  private fun find(handle: Int) = devices[handle] ?: throw CodeException("internal")

  override fun definition() = ModuleDefinition {
    Name("ProtectedCore")

    AsyncFunction("open") Coroutine
      { account: String, input: String, isKept: Boolean, hasRecords: Boolean ->
        answer {
          val key = when {
            isKept && hasRecords -> reach.run { keys.read(account) }
            isKept -> reach.run { keys.create(account) }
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
      answer {
        val device = find(handle).device
        mapOf("answer" to device.call(name, secrets.filled(name, input, now()) ?: input))
      }
    }

    // No device is needed for these two, and the line is free while the window of the system is open.
    AsyncFunction("askPasskey") Coroutine { options: String, isForChats: Boolean ->
      answer {
        kept(Passkey.ask(PasskeyRequest.asking(options, isForChats), screen()), isForChats)
      }
    }

    AsyncFunction("makePasskey") Coroutine { options: String, isForChats: Boolean ->
      answer {
        kept(Passkey.make(PasskeyRequest.making(options, isForChats), screen()), isForChats)
      }
    }

    AsyncFunction("forgetPasskey") Coroutine { id: String ->
      answer {
        secrets.forget(id)
        mapOf("answer" to "")
      }
    }

    AsyncFunction("close") Coroutine { handle: Int ->
      answer {
        devices.remove(handle)?.device?.close()
        secrets.forget()
        mapOf("answer" to "")
      }
    }

    // While the key is not erased the device stays open, so that it can be asked for again.
    AsyncFunction("erase") Coroutine { handle: Int ->
      answer {
        val account = find(handle).account
        reach.run { keys.delete(account) }
        devices.remove(handle)?.device?.close()
        secrets.forget()
        runCatching { files.empty() }
        mapOf("answer" to "")
      }
    }

    AsyncFunction("storeDirectory") Coroutine { ->
      answer {
        val folder = File(context.noBackupFilesDir, "protected")
        if (!folder.isDirectory && !folder.mkdirs()) throw CodeException("internal")
        mapOf("answer" to folder.path)
      }
    }

    AsyncFunction("filesDirectory") Coroutine { ->
      answer { mapOf("answer" to files.directory().path) }
    }

    // What an application left that was ended goes before anybody asks for a file.
    OnCreate {
      thread.execute { runCatching { files.directory() } }
    }

    OnDestroy {
      thread.execute {
        devices.values.forEach { it.device.close() }
        devices.clear()
        secrets.forget()
      }
      thread.shutdown()
      reach.close()
    }
  }
}
