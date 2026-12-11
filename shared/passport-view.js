// Passport photos are encrypted files that only the server can read. The admin asks for one with the owner's
// sign-in; the server writes down the opening and sends a watermarked copy. Nothing is fetched before the tap.

const VIEW_URL = "https://europe-west1-sleepy-5c962.cloudfunctions.net/passportView";

export function passportPath(value) {
  const s = String(value || "");
  if (s.startsWith("passport_uploads/")) return s;
  const m = /\/o\/(passport_uploads%2F[^?#]+)/.exec(s);   // an old-style link to the same file
  return m ? decodeURIComponent(m[1]) : "";
}

// A name for this browser, so that an opening from a device not seen before can raise an alarm.
function deviceId(storage) {
  let id = storage.getItem("maxela.device");
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
    storage.setItem("maxela.device", id);
  }
  return id;
}

const REFUSED = {
  401: "Sign in again to see the photo",
  403: "Only the owner can see passport photos",
  404: "The photo is not there any more",
  503: "Photos can't be opened right now",
};

export function createPassportViewer({ token, info, remove, url = VIEW_URL, storage = localStorage }) {
  return {
    async open(value, guestId) {
      const path = passportPath(value);
      if (!path) throw new Error("No private file for this record");
      const response = await fetch(url, {
        method: "POST",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + await token() },
        body: JSON.stringify({ path, guestId: guestId || "", device: deviceId(storage) }),
      });
      if (!response.ok) throw new Error(REFUSED[response.status] || "Could not open the photo");
      const blob = await response.blob();
      const href = URL.createObjectURL(blob);
      return { url: href, pdf: blob.type === "application/pdf", close: () => URL.revokeObjectURL(href) };
    },
    async info(value) {
      const path = passportPath(value);
      if (!path) return null;
      const r = await info({ paths: [path], device: deviceId(storage) });
      return (r && r.ok && r.photos[path]) || null;
    },
    async remove(value) {
      const r = await remove({ path: passportPath(value), device: deviceId(storage) });
      if (!r || !r.ok) throw new Error((r && r.message) || "Could not delete the photo");
    },
  };
}
