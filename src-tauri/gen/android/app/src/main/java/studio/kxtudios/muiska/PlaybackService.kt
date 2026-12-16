package studio.kxtudios.muiska

import android.app.PendingIntent
import android.content.Intent
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.Player
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService

/**
 * Servicio en primer plano de Media3: notificación con controles, pantalla de bloqueo,
 * botones de auriculares y que Android no corte el audio en segundo plano.
 * La cola vive en la UI, así que «siguiente»/«anterior» se le reenvían.
 */
class PlaybackService : MediaSessionService() {
  private var session: MediaSession? = null

  override fun onCreate() {
    super.onCreate()
    val player = object : ForwardingPlayer(NativePlayer.get(this)) {
      private val extra = listOf(
        Player.COMMAND_SEEK_TO_NEXT,
        Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
        Player.COMMAND_SEEK_TO_PREVIOUS,
        Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
      )

      override fun getAvailableCommands(): Player.Commands =
        super.getAvailableCommands().buildUpon().addAll(*extra.toIntArray()).build()

      override fun isCommandAvailable(command: Int): Boolean = command in extra || super.isCommandAvailable(command)

      // Si la siguiente ya está en la lista, se pasa aquí mismo (funciona aunque la UI esté
      // congelada); si no, decide la cola de la UI.
      override fun seekToNext() = next()
      override fun seekToNextMediaItem() = next()
      override fun seekToPrevious() = prev()
      override fun seekToPreviousMediaItem() = prev()

      private fun next() {
        if (wrappedPlayer.hasNextMediaItem()) wrappedPlayer.seekToNextMediaItem() else NativePlayer.remote("next")
      }

      private fun prev() {
        if (wrappedPlayer.currentPosition > 3000) wrappedPlayer.seekTo(0) else NativePlayer.remote("prev")
      }
    }
    val open = PendingIntent.getActivity(
      this,
      0,
      Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    session = MediaSession.Builder(this, player).setSessionActivity(open).build().also { addSession(it) }
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

  // Cerrar la app desde recientes: si no suena nada, el servicio también se va.
  override fun onTaskRemoved(rootIntent: Intent?) {
    val p = NativePlayer.player()
    if (p == null || !p.playWhenReady || p.mediaItemCount == 0) {
      stopSelf()
    }
  }

  override fun onDestroy() {
    session?.release()
    session = null
    super.onDestroy()
  }
}
