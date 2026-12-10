// Passport photos are private files: the admin page fetches them with its own login and shows them from memory.
// What a guest record stores is either the file's path or an old-style link; both lead to the same file.

export function passportPath(value) {
  const s = String(value || "");
  if (s.startsWith("passport_uploads/")) return s;
  const m = /\/o\/(passport_uploads%2F[^?#]+)/.exec(s);
  return m ? decodeURIComponent(m[1]) : "";
}

export function createPassportLoader({ storage, ref, getBlob }) {
  const cache = new Map();
  const asDataUrl = blob => new Promise((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(reader.result);
    reader.onerror = () => fail(reader.error);
    reader.readAsDataURL(blob);
  });
  return async function passportSrc(value) {
    const path = passportPath(value);
    if (!path) return /^https:\/\//.test(value || "") ? value : "";   // a photo kept outside our storage
    if (!cache.has(path)) cache.set(path, await asDataUrl(await getBlob(ref(storage, path))));
    return cache.get(path);
  };
}
