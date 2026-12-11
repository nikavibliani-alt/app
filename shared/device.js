// A name this browser keeps, so a sign-in or an opened passport from a device not seen before can raise an alert.
export function deviceId(storage = localStorage) {
  let id = storage.getItem("maxela.device");
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
    storage.setItem("maxela.device", id);
  }
  return id;
}
