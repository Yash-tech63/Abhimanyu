import React from "react";

/**
 * Floating "incoming call" prompt shown on top of the whole screen.
 *
 * Used by the patient app shell (App.jsx) and the doctor portal so a call
 * is visible from any page, not only inside the consultation window.
 */
export default function IncomingCallBanner({
  call,
  fallbackName = "They",
  onJoin,
  onDecline,
  joinLabel = "Join call",
  zIndexClass = "z-[250]",
}) {
  if (!call) return null;

  return (
    <div
      className={`fixed inset-x-0 top-4 ${zIndexClass} mx-auto flex w-[calc(100%-1.5rem)] max-w-xl flex-col gap-3 rounded-2xl border border-emerald-200 bg-white p-4 shadow-2xl sm:flex-row sm:items-center sm:justify-between`}
      role="alert"
    >
      <div className="min-w-0">
        <p className="text-[10px] font-black uppercase tracking-widest text-emerald-600">
          📞 Incoming video call
        </p>
        <p className="truncate text-sm font-bold text-slate-800">
          {call.fromName || fallbackName} is calling
          {call.tokenNumber ? ` · Token #${call.tokenNumber}` : ""}
        </p>
        {typeof Notification !== "undefined" &&
          Notification.permission === "denied" && (
            <p className="mt-1 text-[11px] font-semibold text-amber-600">
              Browser notifications blocked — allow them in site settings for
              background alerts.
            </p>
          )}
      </div>
      <div className="flex shrink-0 gap-2">
        <button
          type="button"
          onClick={onDecline}
          className="rounded-xl bg-slate-100 px-4 py-2 text-sm font-black text-slate-600 hover:bg-slate-200"
        >
          Decline
        </button>
        <button
          type="button"
          onClick={onJoin}
          className="rounded-xl bg-emerald-600 px-4 py-2 text-sm font-black text-white hover:bg-emerald-700"
        >
          {joinLabel}
        </button>
      </div>
    </div>
  );
}
