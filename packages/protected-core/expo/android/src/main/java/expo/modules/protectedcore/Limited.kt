package expo.modules.protectedcore

import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Work of the system that may take long or never end, on a thread of its own. Whoever asks is told
 * `keys_unavailable` after [millis]. What has begun by then goes on, so the next piece waits for it, and
 * a late end of the one cannot undo the other. What has not begun by then never begins.
 */
internal class Limited(name: String, private val millis: Long) {
  private val worker = Executors.newSingleThreadExecutor { Thread(it, name).apply { isDaemon = true } }
  private val scope = CoroutineScope(worker.asCoroutineDispatcher())

  suspend fun <T> run(work: () -> T): T {
    val given = scope.async { runCatching(work) }
    val ended = try {
      withTimeoutOrNull(millis) { given.await() }
    } finally {
      given.cancel()
    }
    return (ended ?: throw CodeException("keys_unavailable")).getOrThrow()
  }

  fun close() = worker.shutdown()
}
