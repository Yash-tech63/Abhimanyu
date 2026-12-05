// ------------------------------------------------------------------
// Incoming-call alerts shared by the patient and doctor screens.
//
// - Ringtone: a small Web Audio loop (no asset needed).
// - Browser notification: only if the user granted permission.
// ------------------------------------------------------------------

let activeRing = null;

// Which consultation room is currently open. A call for that room is shown
// inside LiveConsultation, so the global banner/ringtone must stay quiet.
let openConsultationId = null;

export function setOpenConsultation(tokenId) {
  openConsultationId = tokenId ? String(tokenId) : null;
}

export function isConsultationOpen(tokenId) {
  if (!tokenId) return false;
  return String(tokenId) === openConsultationId;
}

export async function requestNotificationPermission() {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  if (Notification.permission === "granted") return "granted";
  if (Notification.permission === "denied") return "denied";
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export function showCallNotification({ title, body, tag = "incoming-call", onClick } = {}) {
  if (
    typeof window === "undefined" ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  ) {
    return null;
  }
  try {
    const notification = new Notification(title || "Incoming call", {
      body: body || "",
      tag,
      requireInteraction: true,
    });
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        /* ignore */
      }
      if (typeof onClick === "function") onClick();
      notification.close();
    };
    return notification;
  } catch {
    return null;
  }
}

export function startRingtone() {
  // Already ringing: reuse the existing loop.
  if (activeRing) return activeRing;
  if (typeof window === "undefined") return () => {};

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return () => {};

  let ctx;
  try {
    ctx = new AudioCtx();
  } catch {
    return () => {};
  }

  // Autoplay policy may start the context suspended until the page has
  // had a user gesture; resuming is harmless when it is already running.
  try {
    ctx.resume?.();
  } catch {
    /* ignore */
  }

  const gain = ctx.createGain();
  gain.gain.value = 0.0001;
  gain.connect(ctx.destination);

  const oscillator = ctx.createOscillator();
  oscillator.type = "sine";
  oscillator.frequency.value = 880;
  oscillator.connect(gain);
  oscillator.start();

  let high = true;
  const tick = () => {
    high = !high;
    const now = ctx.currentTime;
    try {
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(high ? 0.09 : 0.0001, now, 0.02);
      oscillator.frequency.setValueAtTime(high ? 880 : 660, now);
    } catch {
      /* context closed */
    }
  };
  tick();
  const interval = setInterval(tick, 500);

  try {
    navigator.vibrate?.([300, 150, 300, 150, 300]);
  } catch {
    /* unsupported */
  }

  const stop = () => {
    clearInterval(interval);
    try {
      gain.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.02);
    } catch {
      /* ignore */
    }
    try {
      oscillator.stop(ctx.currentTime + 0.15);
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        ctx.close();
      } catch {
        /* ignore */
      }
    }, 250);
    if (activeRing === stop) activeRing = null;
  };

  activeRing = stop;
  return stop;
}

export function stopRingtone() {
  const stop = activeRing;
  activeRing = null;
  if (stop) stop();
}
