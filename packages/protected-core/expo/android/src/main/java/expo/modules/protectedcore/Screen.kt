package expo.modules.protectedcore

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.transformLatest

/** The states of a screen, the present one first. For the main thread. */
internal fun LifecycleOwner.states(): Flow<Lifecycle.State> = callbackFlow {
  // An observer is told of every step up to the present state.
  val observer = LifecycleEventObserver { _, event -> trySend(event.targetState) }
  if (lifecycle.currentState == Lifecycle.State.DESTROYED) trySend(Lifecycle.State.DESTROYED)
  lifecycle.addObserver(observer)
  awaitClose { lifecycle.removeObserver(observer) }
}

/**
 * Returns when no answer comes any more from a window of the system that lies over the screen. The system
 * does not say so when that window ends without its person, with an update of its owner for example. Then
 * the screen has ended too, or it has been in front again for [millis]. A person may take any time.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal suspend fun Flow<Lifecycle.State>.untilAlone(millis: Long) {
  transformLatest {
    when (it) {
      Lifecycle.State.DESTROYED -> emit(Unit)
      Lifecycle.State.RESUMED -> {
        delay(millis)
        emit(Unit)
      }
      else -> Unit
    }
  }.first()
}
