// Passport photos are private files. The admin asks the server for a link that works for two minutes;
// the server records who asked and every view.

export function passportPath(value) {
  const s = String(value || "");
  if (s.startsWith("passport_uploads/")) return s;
  const m = /\/o\/(passport_uploads%2F[^?#]+)/.exec(s);   // an old-style link to the same file
  return m ? decodeURIComponent(m[1]) : "";
}

export function createPassportLoader({ link }) {
  return async function passportLink(value, guestId) {
    const path = passportPath(value);
    if (!path) throw new Error("No private file for this record");
    const r = await link({ path, guestId: guestId || "" });
    if (!r || !r.ok) throw new Error((r && r.message) || "Could not open the file");
    return { url: r.url, pdf: r.contentType === "application/pdf" };
  };
}
