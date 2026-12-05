/**
 * Eine Kamera-Kachel: Video, Statusanzeige, Verbindungsverwaltung.
 *
 * Der Zustandsautomat ist absichtlich klein gehalten:
 *
 *   connecting ──→ live ──→ stalled ──→ connecting  (Schleife)
 *                            │
 *                            └──→ lost  (nach mehreren Fehlversuchen)
 *
 * Wichtig: die Kachel zeigt IMMER an, was sie gerade ist. Es gibt keinen
 * Zustand, in dem ein altes Standbild als Livebild durchgehen könnte.
 */

import {
  connectWebRTC, connectMSE, describeRanges, safe,
  type Connection, type Transport,
} from './transport'
import { Watchdog, backoffMs } from './watchdog'
import { startAlarm, stopAlarm } from './keepalive'
import { icon } from './icons'
import { logEvent } from './log'

export type TileState = 'connecting' | 'live' | 'stalled' | 'lost'

export interface CamConfig {
  id: string
  name: string
  /** Alternativer Stream-Name für schwache Geräte (VGA-Substream). */
  sd?: string
  /** Bei Verbindungsverlust Alarm auslösen. Für die Babycams: ja. */
  alarm?: boolean
  /**
   * Ton nach dem Start an? Fehlt der Wert, gilt `true`.
   *
   * Absicht: bei einem Babyfon ist Ton der Normalfall, nicht die
   * Ausnahme. Der Wert steht in `cams.json` und ist damit ohne neuen
   * Build änderbar — wer eine Cam stumm haben will, setzt dort `false`.
   */
  sound?: boolean
}

/**
 * Kann dieses Gerät Bild-in-Bild?
 *
 * Zwei Wege, weil Safari (macOS wie iOS) die Standard-API lange nicht
 * hatte und bis heute den eigenen Weg zuverlässiger bedient. iOS meldet
 * `document.pictureInPictureEnabled` gar nicht erst.
 */
function pipSupported(video: HTMLVideoElement): boolean {
  return (
    document.pictureInPictureEnabled === true ||
    typeof (video as any).webkitSetPresentationMode === 'function'
  )
}

/** Ab so vielen Fehlversuchen in Folge gilt die Cam als "lost" und der Alarm geht los. */
const LOST_AFTER = 3

/**
 * Deckel für den Verbindungsaufbau.
 *
 * Beide Transporte können hängen bleiben, ohne je zu scheitern: MSE
 * wartet auf die Init-Nachricht von go2rtc, die über einen offenen, aber
 * stummen WebSocket nie kommt. Ohne diesen Deckel bliebe die Kachel für
 * immer auf "Verbinde…" stehen — kein Watchdog, kein Reconnect, und vor
 * allem kein Alarm, weil der Fehlversuchszähler nie hochzählt. Eine
 * tote Kamera, die niemandem auffällt, ist bei einer Babycam der
 * schlechteste aller Ausgänge.
 */
const CONNECT_TIMEOUT_MS = 15000

/** Lässt eine Promise scheitern, statt sie ewig offen zu lassen. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`keine Antwort beim Verbindungsaufbau (${ms / 1000}s)`)),
      ms,
    )
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

export class CamTile {
  readonly el: HTMLElement
  private video: HTMLVideoElement
  private badge: HTMLElement
  private label: HTMLElement
  private reason: HTMLElement

  /** Echtes Seitenverhältnis, sobald das erste Bild es verraten hat. */
  aspect = 16 / 9

  private conn: Connection | null = null
  private dog: Watchdog | null = null
  private abort: AbortController | null = null
  private retryTimer: number | undefined
  private attempt = 0
  private state: TileState = 'connecting'
  private disposed = false

  constructor(
    private cam: CamConfig,
    private base: string,
    private transport: Transport,
    private useSd: boolean,
  ) {
    this.el = document.createElement('article')
    this.el.className = 'tile'

    this.video = document.createElement('video')
    this.video.autoplay = true
    this.video.playsInline = true
    this.video.muted = true // Start immer stumm — Autoplay mit Ton blockt jeder Browser
    this.video.preload = 'none'

    this.badge = document.createElement('div')
    this.badge.className = 'badge'

    this.label = document.createElement('div')
    this.label.className = 'label'

    // Zeigt den letzten Fehlergrund, sobald die Kachel rot ist. Auf dem
    // Fire Tablet gibt es keine Entwicklerkonsole — ohne diese Zeile
    // bleibt dort nur "Verbindung weg" ohne jeden Anhaltspunkt.
    this.reason = document.createElement('div')
    this.reason.className = 'reason'

    // Die Kachel übernimmt das Seitenverhältnis des tatsächlichen
    // Bildes. Ohne das steckt ein 4:3-Substream (640x480) in einer
    // 16:9-Kachel und bekommt schwarze Balken links und rechts.
    // Als CSS-Variable, damit die Vollbildregel weiter gewinnt.
    const adoptAspect = () => {
      const { videoWidth: w, videoHeight: h } = this.video
      if (w > 0 && h > 0) {
        this.el.style.setProperty('--ar', `${w} / ${h}`)
        this.aspect = w / h
        // Das Raster in main.ts rechnet mit den echten Seitenverhält-
        // nissen — es muss erfahren, wenn eines feststeht.
        this.el.dispatchEvent(new CustomEvent('tileaspect', { bubbles: true }))
      }
    }
    // Pausen und Stummschaltungen, die nicht von uns kommen, sind
    // genau das, was man auf dem iPhone ohne Konsole nicht sieht.
    this.video.addEventListener('pause', () => {
      logEvent(this.cam.id, `Video pausiert (muted=${this.video.muted})`)
    })
    this.video.addEventListener('volumechange', () => {
      if (this.video.muted !== (this.el.dataset.muted === 'true')) {
        logEvent(this.cam.id, `muted von außen geändert: ${this.video.muted}`)
      }
    })
    this.video.addEventListener('loadedmetadata', adoptAspect)
    this.video.addEventListener('resize', adoptAspect)

    // Ein Dekodierfehler beendet die Wiedergabe, ohne dass irgendetwas
    // wirft: die Kachel bliebe stumm auf "Verbinde…" stehen. Genau das
    // hat uns die Diagnose gezeigt — video.error 3, sonst nichts.
    this.video.addEventListener('error', () => {
      const e = this.video.error
      // Nur reagieren, solange eine Verbindung steht. Beim Aufräumen
      // feuert das Element sonst in einen bereits laufenden Neuaufbau.
      if (!e || this.disposed || !this.conn) return
      this.note(`Videofehler ${e.code}: ${e.message || 'ohne Meldung'}`)
      this.setState('stalled')
      this.scheduleRetry()
    })

    this.el.append(this.video, this.label, this.badge, this.reason)
    if (pipSupported(this.video)) this.el.append(this.pipButton())
    // Nicht nur `video.muted` setzen, sondern über setMuted gehen: sonst
    // fehlt `data-muted` bis zum ersten Umschalten, und die Kachel zeigt
    // gar kein Tonsymbol — weder an noch aus.
    this.setMuted(true)
    this.setState('connecting')
  }

  get id() { return this.cam.id }
  get name() { return this.cam.name }
  get muted() { return this.video.muted }

  /** Soll diese Cam nach dem Start Ton haben? Ohne Angabe: ja. */
  get wantsSound() { return this.cam.sound !== false }

  // ── Bild-in-Bild ──────────────────────────────────────────────────

  /**
   * Der eigentliche Zweck bei einer Babycam: iOS spielt ein
   * Bild-in-Bild-Fenster weiter, wenn die App in den Hintergrund geht.
   * Ohne PiP ist der Stream weg, sobald man die App wegwischt.
   *
   * Ein Reconnect beendet das Fenster — `video.load()` beim Aufräumen
   * lässt sich nicht vermeiden. Nach einem Aussetzer muss man PiP also
   * neu anfordern.
   */
  private pipButton(): HTMLElement {
    const b = document.createElement('button')
    b.className = 'pip'
    b.type = 'button'
    b.title = 'Bild-in-Bild'
    b.setAttribute('aria-label', 'Bild-in-Bild')
    // Echtes Icon statt des ⧉-Zeichens: das Zeichen fällt je nach
    // System-Font anders aus — auf dem Fire Tablet war es kaum als
    // Knopf zu erkennen.
    b.innerHTML =
      '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">' +
      '<rect x="3" y="5" width="18" height="14" rx="2" fill="none" ' +
      'stroke="currentColor" stroke-width="2"/>' +
      '<rect x="12" y="12" width="7" height="5" rx="1" fill="currentColor"/></svg>'
    b.addEventListener('click', (e) => {
      // Sonst schaltet der Klick zusätzlich das Vollbild der Kachel um.
      e.stopPropagation()
      void this.togglePip()
    })
    return b
  }

  pipActive(): boolean {
    return (
      document.pictureInPictureElement === this.video ||
      (this.video as any).webkitPresentationMode === 'picture-in-picture'
    )
  }

  async togglePip() {
    const v = this.video as any
    try {
      // Safaris eigener Weg zuerst: auf iOS gibt es nur diesen, und auf
      // macOS ist er der ältere und verlässlichere.
      if (typeof v.webkitSetPresentationMode === 'function') {
        v.webkitSetPresentationMode(this.pipActive() ? 'inline' : 'picture-in-picture')
        return
      }
      if (this.pipActive()) await document.exitPictureInPicture()
      else await this.video.requestPictureInPicture()
    } catch (err) {
      // Kein Grund, die Kachel zu stören — aber im Verlauf soll es
      // stehen. Häufigster Fall: noch kein Bild dekodiert.
      this.note(`Bild-in-Bild nicht möglich: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Ton einschalten, sofern für diese Cam vorgesehen.
   *
   * Meldet, ob der Browser mitgespielt hat. Ohne echte Nutzergeste
   * lehnen alle Browser die Wiedergabe mit Ton ab — dann bleibt die
   * Kachel stumm, statt gar nicht mehr zu laufen, und die Bedienleiste
   * bietet den Knopf an.
   */
  async tryUnmute(): Promise<boolean> {
    if (!this.wantsSound) return true
    return this.unmute()
  }

  /**
   * Ton an — auf ausdrücklichen Wunsch, unabhängig von `cams.json`.
   *
   * Getrennt von `tryUnmute()`, weil ein Tap auf den Schalter etwas
   * anderes ist als der Standard beim Start: wer eine als `sound: false`
   * konfigurierte Cam anschaltet, meint genau das.
   *
   * Das `play()` ist kein Beiwerk. Stummschaltung aufzuheben genügt
   * nicht, wenn das Element zwischendurch pausiert wurde — und der Tap
   * ist zugleich die Nutzergeste, die Browser für Ton verlangen.
   */
  async unmute(): Promise<boolean> {
    this.setMuted(false)

    // `play()` kennt DREI Ausgänge, nicht zwei: Erfolg, Ablehnung — und
    // ewiges Warten. Die Promise bleibt offen, solange keine Daten
    // ankommen, bei einer gestörten Kamera also für immer. Genau das hat
    // auf dem Fire Tablet den ganzen Startknopf aufgehängt: eine Cam war
    // nicht erreichbar, ihr play() hing, das Promise.all über alle
    // Kacheln kam nie zurück — und "dann passiert nix".
    //
    // Die Ablehnung durch den Browser (Autoplay-Richtlinie) kommt
    // dagegen sofort. Deshalb: kurz auf eine Ablehnung warten, danach
    // optimistisch weitermachen. Ob wirklich Bild und Ton laufen,
    // beurteilt ohnehin der Watchdog, nicht diese Funktion.
    const played = this.video.play().then(
      () => {
        logEvent(this.cam.id, 'Ton an: play() ok')
        return true
      },
      (err) => {
        logEvent(this.cam.id, `Ton an: play() abgelehnt (${err?.name ?? err})`)
        return false
      },
    )
    const ok = await Promise.race([
      played,
      new Promise<boolean>((r) => setTimeout(() => r(true), 1500)),
    ])
    if (!ok) this.setMuted(true)
    // Ob der Ton danach WIRKLICH läuft, zeigt erst der Zustand kurz
    // später: Safari kann ein Element beim Lautstellen ohne Geste
    // pausieren oder wieder stumm schalten, ohne dass play() scheitert.
    setTimeout(() => {
      if (this.disposed) return
      logEvent(this.cam.id, `Ton nach 2 s: muted=${this.video.muted} paused=${this.video.paused}`)
    }, 2000)
    // Eine SPÄTE Ablehnung (nach dem Timeout) trotzdem ehrlich zeigen —
    // setMuted feuert das Ereignis, auf das die Schalter hören.
    void played.then((res) => {
      if (!res && !this.disposed) this.setMuted(true)
    })
    return ok
  }

  /** Der Stream-Name in go2rtc — je nach Gerät HD oder Substream. */
  private get src(): string {
    return this.useSd && this.cam.sd ? this.cam.sd : this.cam.id
  }

  async connect() {
    if (this.disposed) return

    // Einen noch laufenden Reconnect-Timer verwerfen. Ohne das reißt er
    // eine gerade wiederhergestellte Verbindung sofort wieder ab: kommt
    // die App aus dem Hintergrund zurück, ruft main.ts connect() auf,
    // während der alte 15-Sekunden-Timer noch pendelt — und der macht
    // dann kurz nach dem Wiederverbinden ein zweites Mal teardown().
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined

    this.teardown()
    this.setState('connecting')

    this.abort = new AbortController()
    const signal = this.abort.signal

    try {
      this.conn = await withTimeout(
        this.transport === 'webrtc'
          ? connectWebRTC(this.base, this.src, this.video, signal)
          : connectMSE(this.base, this.src, this.video, signal),
        CONNECT_TIMEOUT_MS,
      )

      // NICHT awaiten. Nach einem Dekodierfehler kommt diese Promise in
      // Safari nie zurück — und weil sie außerhalb von
      // CONNECT_TIMEOUT_MS liegt, blieb connect() dann endgültig
      // stehen: kein Watchdog, kein Reconnect, kein Alarm. Ob die
      // Wiedergabe wirklich läuft, beantwortet ohnehin erst der erste
      // dekodierte Frame.
      void this.video.play().catch(() => {})

      if (signal.aborted) return

      // Die Kachel bleibt auf "Verbinde…", bis wirklich ein Bild
      // dekodiert wurde. Eine ausgehandelte Verbindung ist noch kein
      // Livebild — und "Live" ohne Bild ist genau die Lüge, die diese
      // App nicht erzählen darf.
      this.dog = new Watchdog(
        this.video,
        this.conn,
        () => {
          // Kein throw, also auch kein Eintrag in den Dev-Tools. Bei
          // WebRTC ist das der Normalfall eines kaputten Medienpfads:
          // die Signalisierung klappt, nur es kommt nie ein Bild.
          this.note(`keine Frames (${this.transport})`)
          this.setState('stalled')
          this.scheduleRetry()
        },
        () => {
          // Erst das erste Bild zählt als geglückter Versuch. Würde der
          // Zähler schon nach der Aushandlung zurückgesetzt, käme eine
          // Cam, die zwar aushandelt aber nie ein Bild liefert, niemals
          // in den Zustand "lost": jeder Reconnect setzte ihn auf 0
          // zurück, und der Alarm bliebe für immer stumm.
          this.attempt = 0
          this.reason.textContent = ''
          this.setState('live')
        },
      )
      this.dog.start()
    } catch (err) {
      if (!signal.aborted) {
        this.note(err instanceof Error ? err.message : String(err))
        // Aufräumen, bevor der nächste Versuch startet: bei einem
        // Timeout läuft der Verbindungsaufbau sonst im Hintergrund
        // weiter und hält seinen Socket offen.
        this.teardown()
        this.scheduleRetry()
      }
    }
  }

  /**
   * Hält den letzten Fehlergrund fest — in der Konsole und auf der
   * Kachel.
   *
   * Vorher stand hier ein blankes `catch {}`. Das hat jeden Grund
   * verschluckt: die Kachel wurde rot, die Konsole blieb leer, und beim
   * Einrichten war nicht zu unterscheiden, ob go2rtc nicht erreichbar
   * ist, der Stream-Name nicht stimmt oder nur keine Frames ankommen.
   */
  private note(msg: string) {
    console.warn(`[cam-viewer/${this.cam.id}] ${msg}`)
    this.reason.textContent = msg
    logEvent(this.cam.id, msg)
  }

  /**
   * Vollbild der Kachel für `?debug=1`.
   *
   * Bewusst alles auf einmal: Zustand, Zähler, Videoelement, Transport.
   * Wer bei einem stummen Fehler sucht, weiß vorher nicht, welcher Wert
   * der entscheidende ist — heute war es `buffered.length`, davor die
   * ICE-Kandidaten, davor der ausgehandelte Codec.
   */
  async diagnostics(): Promise<Record<string, unknown>> {
    const v = this.video
    const out: Record<string, unknown> = {
      id: this.cam.id,
      src: this.src,
      state: this.state,
      attempt: this.attempt,
      lastReason: this.reason.textContent || null,
      staleForMs: this.dog?.staleFor() ?? null,
      video: {
        readyState: v.readyState,
        networkState: v.networkState,
        currentTime: Number(v.currentTime.toFixed(2)),
        buffered: safe(() => describeRanges(v.buffered)),
        size: `${v.videoWidth}x${v.videoHeight}`,
        paused: v.paused,
        muted: v.muted,
        volume: v.volume,
        // Safari: wächst nur, wenn wirklich Ton dekodiert wird.
        audioDecodedBytes: (v as any).webkitAudioDecodedByteCount ?? null,
        audioTracks: safe(() => describeAudioTracks(v)),
        error: v.error ? `${v.error.code}: ${v.error.message}` : null,
      },
    }
    if (this.conn) {
      try {
        Object.assign(out, await this.conn.diagnostics())
      } catch (err) {
        out.connDiagnosticsError = String(err)
      }
    } else {
      out.connection = 'keine'
    }
    return out
  }

  private scheduleRetry() {
    if (this.disposed) return
    this.attempt++
    if (this.attempt >= LOST_AFTER) {
      this.setState('lost')
      if (this.cam.alarm) startAlarm()
    }
    clearTimeout(this.retryTimer)
    this.retryTimer = window.setTimeout(() => void this.connect(), backoffMs(this.attempt))
  }

  private setState(s: TileState) {
    if (s !== this.state) logEvent(this.cam.id, `→ ${s}`)
    this.state = s
    this.el.dataset.state = s
    this.badge.textContent = {
      connecting: 'Verbinde…',
      live: 'Live',
      stalled: 'Kein Bild',
      lost: 'Verbindung weg',
    }[s]
    // Der Alarm gilt global: er verstummt erst, wenn keine Kachel mehr
    // "lost" ist. Das prüft main.ts, weil eine Kachel den Zustand der
    // anderen nicht kennt.
    this.el.dispatchEvent(new CustomEvent('tilestate', { bubbles: true, detail: s }))
  }

  isLost() { return this.state === 'lost' }

  setMuted(m: boolean) {
    const changed = this.video.muted !== m || this.el.dataset.muted !== String(m)
    this.video.muted = m
    this.el.dataset.muted = String(m)
    // Beide Zustände zeigen, nicht nur "Ton an": ein fehlendes Symbol
    // wäre nicht von "diese Kachel kennt kein Tonsymbol" zu unterscheiden.
    this.label.innerHTML = `<span>${this.cam.name}</span>${icon(m ? 'muted' : 'sound', 13)}`
    // Die Schalter in der Leiste können den Zustand nicht abfragen, wenn
    // er sich von selbst ändert — etwa beim Stummschalten im Hintergrund
    // oder einer spät abgelehnten Tonfreigabe. Deshalb sagt die Kachel
    // Bescheid, statt dass jemand pollt.
    if (changed) this.el.dispatchEvent(new CustomEvent('tilemuted', { bubbles: true }))
  }

  /**
   * Verbindung ruhen lassen — für ausgeblendete Kameras.
   *
   * Kein `dispose()`: die Kachel bleibt voll funktionsfähig und kommt
   * mit `connect()` zurück. Wichtig ist das Aufräumen des Retry-Timers,
   * sonst verbindet eine ausgeblendete Kamera im Hintergrund munter
   * weiter und zieht Bandbreite für ein Bild, das niemand sieht.
   */
  suspend() {
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    this.attempt = 0
    this.teardown()
    this.setState('connecting')
  }

  /** Aktuelles Bild als PNG. Liefert null, solange kein Frame da ist. */
  async snapshot(): Promise<Blob | null> {
    const w = this.video.videoWidth
    const h = this.video.videoHeight
    if (!w || !h) return null
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    canvas.getContext('2d')!.drawImage(this.video, 0, 0)
    return new Promise((r) => canvas.toBlob(r, 'image/png'))
  }

  private teardown() {
    this.dog?.stop()
    this.dog = null
    this.abort?.abort()
    this.abort = null
    this.conn?.close()
    this.conn = null
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.retryTimer)
    this.teardown()
    stopAlarm()
  }
}

/**
 * Tonspuren des Elements für `?debug=1`.
 *
 * WebRTC: die Tracks des MediaStreams. MSE: die AudioTrackList, die
 * Safari bereitstellt. "keine" heißt: es gibt nichts, was man lautstellen
 * könnte, und der Ton-Schalter liefe ins Leere.
 */
function describeAudioTracks(v: HTMLVideoElement): unknown {
  const src = v.srcObject
  if (src instanceof MediaStream) {
    const tracks = src.getAudioTracks()
    if (tracks.length === 0) return 'keine (MediaStream)'
    return tracks.map((t) => ({ readyState: t.readyState, enabled: t.enabled, muted: t.muted }))
  }
  const list = (v as any).audioTracks
  if (list && typeof list.length === 'number') {
    if (list.length === 0) return 'keine (MSE)'
    return Array.from({ length: list.length }, (_, i) => ({ enabled: list[i].enabled }))
  }
  return 'unbekannt'
}
