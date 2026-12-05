/**
 * Bildschirm anhalten und akustisch alarmieren.
 */

import { logEvent } from './log'

// ── Wake Lock ───────────────────────────────────────────────────────

let lock: any = null
let requests = 0
let lastError: string | null = null
let listening = false

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err)
}

/**
 * Hält den Bildschirm an.
 *
 * Der Lock geht verloren, sobald der Tab in den Hintergrund wandert —
 * und kommt NICHT von selbst zurück. Ohne das erneute Anfordern bei
 * `visibilitychange` geht das Display nach dem ersten App-Wechsel
 * wieder aus, was man beim Testen leicht übersieht.
 *
 * Jeder Ausgang landet im Verlauf: Auf iOS und macOS ging der Bildschirm
 * trotzdem aus, und ein still verschluckter Fehler ließ keinen Schluss
 * zu, ob der Lock nie kam, abgelehnt oder später wieder freigegeben wurde.
 */
let pending = false

/** Hält die App gerade einen Wake Lock? */
export function wakeLockHeld(): boolean {
  return !!lock && lock.released === false
}

export async function keepScreenOn() {
  const request = async () => {
    // Doppelte Anfragen vermeiden: main.ts ruft bei jeder Berührung an,
    // solange kein Lock gehalten wird.
    if (pending || wakeLockHeld()) return
    pending = true
    requests++
    const wl = (navigator as any).wakeLock
    if (!wl) {
      pending = false
      lastError = 'navigator.wakeLock fehlt'
      logEvent('app', 'Wake Lock: API fehlt')
      return
    }
    try {
      lock = await wl.request('screen')
      lastError = null
      logEvent('app', `Wake Lock: erhalten (Versuch ${requests}, sichtbar: ${document.visibilityState})`)
      lock.addEventListener?.('release', () => logEvent('app', 'Wake Lock: freigegeben'))
    } catch (err) {
      // Kann fehlschlagen, wenn die Seite gerade nicht sichtbar ist.
      // Beim nächsten visibilitychange erneut.
      lastError = errText(err)
      logEvent('app', `Wake Lock: abgelehnt (${lastError})`)
    } finally {
      pending = false
    }
  }

  await request()
  // Nur EIN Listener, auch wenn der Knopf mehrfach getippt wird.
  if (listening) return
  listening = true
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && lock?.released !== false) void request()
  })
}

/** Zustand für `?debug=1`. */
export function wakeLockInfo(): Record<string, unknown> {
  return {
    supported: wakeLockSupported,
    requests,
    held: wakeLockHeld(),
    lastError,
  }
}

export const wakeLockSupported = 'wakeLock' in navigator

// ── Alarm ───────────────────────────────────────────────────────────

let ctx: AudioContext | null = null
let alarmTimer: number | undefined

/**
 * Muss aus einer echten Nutzergeste heraus laufen (Tap/Klick), sonst
 * bleibt der AudioContext gesperrt. Wir hängen das an denselben Tap,
 * mit dem der Nutzer den Ton freigibt.
 */
export function unlockAudio() {
  try {
    ctx ??= new AudioContext()
  } catch (err) {
    logEvent('app', `AudioContext: ${errText(err)}`)
    return
  }
  const c = ctx
  if (c.state === 'suspended') {
    void c.resume().then(
      () => logEvent('app', `AudioContext: ${c.state}`),
      (err) => logEvent('app', `AudioContext resume abgelehnt (${errText(err)})`),
    )
  }
}

/** Zustand für `?debug=1`. */
export function audioInfo(): Record<string, unknown> {
  return {
    audioContext: ctx?.state ?? 'keiner',
    // Safari ab 16.4: bestimmt u. a., ob der Stummschalter am iPhone greift.
    audioSession: (navigator as any).audioSession?.type ?? null,
  }
}

/**
 * Piept im Sekundentakt, bis `stopAlarm()` kommt.
 *
 * Bewusst ein synthetischer Ton statt einer Audiodatei: kein zusätzlicher
 * Request, kein Ladefehler im ungünstigsten Moment, und er funktioniert
 * auch, wenn der Stream gerade die ganze Bandbreite frisst.
 */
export function startAlarm() {
  if (alarmTimer !== undefined || !ctx) return
  const beep = () => {
    if (!ctx) return
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25)
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.3)
  }
  beep()
  alarmTimer = window.setInterval(beep, 1200)
}

export function stopAlarm() {
  clearInterval(alarmTimer)
  alarmTimer = undefined
}
