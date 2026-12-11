// Tells the server about a Google sign-in to an owner page, let in or refused, so a new device or a refused attempt
// reaches the owner's phone. It never holds the page up, and a failure here changes nothing on screen.
import { deviceId } from "./device.js";

const URL_ = "https://europe-west1-sleepy-5c962.cloudfunctions.net/adminSignIn";

export async function reportSignIn(user, page) {
  try {
    const token = await user.getIdToken();
    await fetch(URL_, {
      method: "POST",
      keepalive: true,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ data: { device: deviceId(), page } }),
    });
  } catch (e) { /* the sign-in itself is not affected */ }
}
