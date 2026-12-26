package studio.kxtudios.muiska

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.Util
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import org.json.JSONObject
import org.schabi.newpipe.extractor.services.youtube.YoutubeParsingHelper

/** Cabeceras que googlevideo espera según el cliente de YouTube que firmó la URL. */
object StreamHeaders {
  fun userAgentFor(url: String): String = try {
    when {
      // NewPipeExtractor 0.27 obtiene el audio con los clientes visionOS y web.
      YoutubeParsingHelper.isVisionOsStreamingUrl(url) -> YoutubeParsingHelper.getVisionOsUserAgent(null)
      else -> Http.DESKTOP_UA
    }
  } catch (_: Throwable) {
    Http.DESKTOP_UA
  }

  fun isWeb(url: String): Boolean = try {
    YoutubeParsingHelper.isWebStreamingUrl(url)
  } catch (_: Throwable) {
    false
  }
}

/** Una URL caducada o revocada (403, 404, 410) no se arregla insistiendo: cuanto antes se sepa,
 *  antes se pide otra. El resto (cortes de red) sigue con los reintentos de ExoPlayer. */
private class LoadErrors : DefaultLoadErrorHandlingPolicy() {
  override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
    val http = (info.exception as? HttpDataSource.InvalidResponseCodeException)?.responseCode
    if (http != 403 && http != 404 && http != 410) return super.getRetryDelayMsFor(info)
    return if (info.errorCount > 1) C.TIME_UNSET else 0L
  }
}

/**
 * Reproductor único de la app (ExoPlayer). Vive mientras viva el proceso: lo usan el
 * plugin (órdenes desde la UI) y `PlaybackService` (notificación, pantalla de bloqueo,
 * auriculares). Todo se toca desde el hilo principal.
 */
object NativePlayer {
  private val main = Handler(Looper.getMainLooper())
  private var exo: ExoPlayer? = null

  /** Destino de los eventos hacia la UI (lo fija el plugin). */
  var sink: ((JSONObject) -> Unit)? = null

  /** ¿Se ve la app? Con la pantalla apagada basta contar por dónde va de vez en cuando. */
  var visible = true
    set(value) {
      if (field == value) return
      field = value
      main.removeCallbacks(ticker)
      ticker.run()
    }

  fun runOnMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) block() else main.post(block)
  }

  fun get(context: Context): ExoPlayer {
    exo?.let { return it }
    val app = context.applicationContext
    // UA y origen según la URL: un único factory sirve para todas las pistas.
    val http = OkHttpDataSource.Factory(
      Http.client.newBuilder().addInterceptor { chain ->
        val req = chain.request()
        val url = req.url.toString()
        val b = req.newBuilder().header("User-Agent", StreamHeaders.userAgentFor(url))
        if (StreamHeaders.isWeb(url)) {
          b.header("Origin", "https://www.youtube.com").header("Referer", "https://www.youtube.com/")
        }
        chain.proceed(b.build())
      }.build()
    )
    val player = ExoPlayer.Builder(app)
      // DefaultDataSource: `file://` (descargas) del disco y el resto por OkHttp.
      .setMediaSourceFactory(
        DefaultMediaSourceFactory(DefaultDataSource.Factory(app, http)).setLoadErrorHandlingPolicy(LoadErrors())
      )
      .setAudioAttributes(
        AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(),
        /* handleAudioFocus = */ true,
      )
      .setHandleAudioBecomingNoisy(true) // pausa al desconectar los auriculares
      .setWakeMode(C.WAKE_MODE_NETWORK)
      .build()
    player.addListener(object : Player.Listener {
      override fun onIsPlayingChanged(isPlaying: Boolean) {
        emitState()
        if (isPlaying) tick() else main.removeCallbacks(ticker)
      }
      override fun onPlaybackStateChanged(state: Int) = emitState()
      override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) = emitState()
      // La siguiente pista ya estaba en la lista: ExoPlayer pasa a ella sin esperar a la UI
      // (que puede estar congelada en segundo plano) y luego se lo cuenta.
      override fun onMediaItemTransition(item: MediaItem?, reason: Int) {
        if (item == null) return
        if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_AUTO && reason != Player.MEDIA_ITEM_TRANSITION_REASON_SEEK) return
        sink?.invoke(JSONObject().put("type", "advanced").put("token", item.mediaId))
        // Las anteriores ya no hacen falta: la lista queda en «actual (+ siguiente)».
        main.post {
          val p = exo ?: return@post
          if (p.currentMediaItemIndex > 0) p.removeMediaItems(0, p.currentMediaItemIndex)
        }
      }

      override fun onPlayerError(error: PlaybackException) {
        var cause: Throwable? = error
        var http = 0
        while (cause != null) {
          if (cause is HttpDataSource.InvalidResponseCodeException) {
            http = cause.responseCode
            break
          }
          cause = cause.cause
        }
        val offline = error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
          error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT
        sink?.invoke(
          JSONObject().put("type", "error").put("http", http).put("offline", offline).put("message", error.errorCodeName)
        )
      }
    })
    exo = player
    return player
  }

  private val ticker = object : Runnable {
    override fun run() {
      emitState()
      if (exo?.isPlaying == true) main.postDelayed(this, if (visible) 500 else 5000)
    }
  }

  private fun tick() {
    main.removeCallbacks(ticker)
    main.postDelayed(ticker, 500)
  }

  fun emitState() {
    val p = exo ?: return
    val dur = p.duration
    sink?.invoke(
      JSONObject()
        .put("type", "state")
        .put("playing", p.isPlaying)
        .put("playWhenReady", p.playWhenReady)
        .put("buffering", p.playbackState == Player.STATE_BUFFERING)
        .put("ended", p.playbackState == Player.STATE_ENDED)
        .put("positionMs", p.currentPosition)
        .put("durationMs", if (dur == C.TIME_UNSET) -1 else dur)
        .put("bufferedMs", p.bufferedPosition)
    )
  }

  /** Siguiente/anterior pedidos desde la notificación o los auriculares: los decide la cola de la UI. */
  fun remote(action: String) {
    sink?.invoke(JSONObject().put("type", "remote").put("action", action))
  }

  fun metadata(title: String?, artist: String?, album: String?, artwork: String?): MediaMetadata =
    MediaMetadata.Builder()
      .setTitle(title)
      .setArtist(artist)
      .setAlbumTitle(album)
      .apply { if (!artwork.isNullOrBlank()) setArtworkUri(Uri.parse(artwork)) }
      .build()

  fun load(context: Context, url: String, meta: MediaMetadata, startMs: Long, play: Boolean, volume: Float) {
    // El servicio da la notificación y mantiene vivo el proceso con la pantalla apagada. En
    // segundo plano (p. ej. al pasar la música desde otro equipo) Android puede negarse.
    runCatching { context.startService(Intent(context, PlaybackService::class.java)) }
    val p = get(context)
    p.volume = volume
    p.setMediaItem(MediaItem.Builder().setMediaId("current").setUri(url).setMediaMetadata(meta).build(), startMs)
    p.prepare()
    p.playWhenReady = play
  }

  /**
   * Deja preparada la siguiente pista (o ninguna) detrás de la actual. Con `repeatOne`
   * la actual se repite sola.
   */
  fun setNext(token: String?, url: String?, meta: MediaMetadata?, repeatOne: Boolean) {
    val p = exo ?: return
    p.repeatMode = if (repeatOne) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
    val cur = p.currentMediaItemIndex
    if (p.mediaItemCount > cur + 1) {
      // La misma que ya estaba: quitarla y ponerla tiraría lo que lleva descargado.
      val had = p.getMediaItemAt(cur + 1)
      if (p.mediaItemCount == cur + 2 && had.mediaId == token && had.localConfiguration?.uri.toString() == url) return
      p.removeMediaItems(cur + 1, p.mediaItemCount)
    }
    if (token != null && url != null && meta != null && p.mediaItemCount > 0) {
      p.addMediaItem(MediaItem.Builder().setMediaId(token).setUri(url).setMediaMetadata(meta).build())
    }
  }

  /** Reproduce: desde el principio si había terminado y reconectando si se paró por un fallo. */
  fun play() {
    Util.handlePlayButtonAction(exo)
  }

  fun updateMetadata(meta: MediaMetadata) {
    val p = exo ?: return
    val item = p.currentMediaItem ?: return
    p.replaceMediaItem(p.currentMediaItemIndex, item.buildUpon().setMediaMetadata(meta).build())
  }

  fun player(): ExoPlayer? = exo
}
