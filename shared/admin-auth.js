/**
 * Google sign-in for the admin page. The server functions and the database rules check the same account
 * (pipeline-functions/lib/adminAccess.js, firestore.rules); this screen is only the front door.
 * The page calls this before it reads anything, and continues once an admin is signed in.
 */
import { reportSignIn } from "./sign-in-report.js";
export const ADMIN_EMAILS = ["nikavibliani@gmail.com"];

const FRIENDLY = {
  "auth/popup-blocked": "The sign-in window was blocked. Allow pop-ups for this site, or open the admin in Safari.",
  "auth/popup-closed-by-user": "The sign-in window was closed. Try again.",
  "auth/network-request-failed": "No connection. Check the internet and try again.",
  "auth/unauthorized-domain": "This web address is not allowed to sign in.",
};

export function requireAdmin(sdk) {
  const { auth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, onAuthStateChanged, signOut } = sdk;
  const btn = document.getElementById("admin-signin");
  const msg = document.getElementById("lock-error");
  const note = document.getElementById("lock-note");
  const say = text => { if (msg) msg.textContent = text || ""; };
  const why = e => FRIENDLY[e && e.code] || "Sign-in failed (" + ((e && (e.code || e.message)) || "unknown") + ").";
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ login_hint: ADMIN_EMAILS[0], prompt: "select_account" });

  if (btn) btn.onclick = async () => {
    say(""); btn.disabled = true;
    try {
      await signInWithPopup(auth, provider);
    } catch (e) {
      if (e && (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment")) {
        try { await signInWithRedirect(auth, provider); return; } catch (e2) { say(why(e2)); }
      } else if (!e || e.code !== "auth/cancelled-popup-request") say(why(e));
    }
    btn.disabled = false;
  };
  if (getRedirectResult) getRedirectResult(auth).catch(e => say(why(e)));

  return new Promise(resolve => {
    onAuthStateChanged(auth, user => {
      if (user && user.emailVerified && ADMIN_EMAILS.includes(String(user.email || "").toLowerCase())) {
        reportSignIn(user, "admin");
        resolve(user);
        return;
      }
      if (user) { say("That Google account (" + (user.email || "unknown") + ") has no admin access."); reportSignIn(user, "admin").finally(() => signOut(auth).catch(() => {})); }
      if (note) note.style.display = "none";
      if (btn) { btn.style.display = ""; btn.disabled = false; }
    });
  });
}
