package studio.kxtudios.muiska

import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.downloader.Downloader
import org.schabi.newpipe.extractor.downloader.Request
import org.schabi.newpipe.extractor.downloader.Response
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException
import org.schabi.newpipe.extractor.stream.AudioStream
import org.schabi.newpipe.extractor.stream.DeliveryMethod
import org.schabi.newpipe.extractor.stream.StreamInfo
import java.util.concurrent.TimeUnit

/** Cliente HTTP compartido por el extractor y el reproductor. */
object Http {
  /** User-Agent de escritorio para las peticiones del extractor (como el de NewPipe). */
  const val DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0"

  val client: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(30, TimeUnit.SECONDS)
      .build()
  }
}

/** Adaptador de red para NewPipeExtractor sobre OkHttp. */
private class OkDownloader : Downloader() {
  override fun execute(request: Request): Response {
    val body = request.dataToSend()?.toRequestBody()
    val builder = okhttp3.Request.Builder()
      .url(request.url())
      .method(request.httpMethod(), body)
      .header("User-Agent", Http.DESKTOP_UA)
    for ((name, values) in request.headers()) {
      builder.removeHeader(name)
      for (v in values) builder.addHeader(name, v)
    }
    Http.client.newCall(builder.build()).execute().use { r ->
      if (r.code == 429) throw ReCaptchaException("reCaptcha Challenge requested", request.url())
      return Response(r.code, r.message, r.headers.toMultimap(), r.body?.string(), r.request.url.toString())
    }
  }
}

/**
 * Resolución de audio de YouTube con NewPipeExtractor (Java, se actualiza en días cuando
 * YouTube cambia). Es el equivalente en Android de yt-dlp en escritorio.
 */
object YtResolver {
  @Volatile private var ready = false

  @Synchronized
  private fun init() {
    if (ready) return
    NewPipe.init(OkDownloader())
    ready = true
  }

  /** Mejor audio progresivo (descarga directa) de `videoId`, como JSON para Rust. */
  fun resolve(videoId: String): JSONObject {
    init()
    val info = StreamInfo.getInfo(ServiceList.YouTube, "https://www.youtube.com/watch?v=$videoId")
    val candidates = info.audioStreams.filter { it.deliveryMethod == DeliveryMethod.PROGRESSIVE_HTTP && it.isUrl }
    // Pista de audio original (no doblada) y, entre ellas, la de más calidad.
    val pool = candidates.filter { it.audioTrackType == null || it.audioTrackType.toString() == "ORIGINAL" }
      .ifEmpty { candidates }
    val best: AudioStream = pool.maxByOrNull { it.averageBitrate }
      ?: throw IllegalStateException("YouTube no ofrece audio descargable para $videoId")

    return JSONObject().apply {
      put("url", best.content)
      best.format?.let { put("mime", it.mimeType) }
      best.codec?.let { put("codec", it) }
      if (best.averageBitrate > 0) put("bitrate", best.averageBitrate)
      best.itagItem?.contentLength?.takeIf { it > 0 }?.let { put("contentLength", it) }
      put("userAgent", StreamHeaders.userAgentFor(best.content))
      info.thumbnails.maxByOrNull { it.width }?.let { put("thumbnail", it.url) }
    }
  }
}
