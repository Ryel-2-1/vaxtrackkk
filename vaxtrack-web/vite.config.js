import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const commonHeaders = {
  "X-Frame-Options": "SAMEORIGIN",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(self)",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
  "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
  Pragma: "no-cache",
  Expires: "0",
};

/*
  Dev CSP is relaxed because Vite development mode uses React Refresh/HMR.
  Do not use npm run dev for the final ZAP report.
*/
const devCsp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://www.gstatic.com https://apis.google.com https://accounts.google.com https://www.google.com/recaptcha/ https://maps.googleapis.com https://maps.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https://lh3.googleusercontent.com https://www.gstatic.com https://tile.openstreetmap.org https://firebasestorage.googleapis.com https://maps.googleapis.com https://maps.gstatic.com http://localhost:* http://127.0.0.1:*",
  "connect-src 'self' data: ws://localhost:* http://localhost:* ws://127.0.0.1:* http://127.0.0.1:* https://firestore.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://accounts.google.com https://apis.google.com https://www.gstatic.com https://valhalla1.openstreetmap.de https://asia-southeast1-vaxtrack-staging.cloudfunctions.net https://asia-southeast1-vaxtrack-bef1b.cloudfunctions.net https://maps.googleapis.com https://places.googleapis.com https://mapsresources-pa.googleapis.com https://maps.gstatic.com https://content-firebaseappcheck.googleapis.com https://www.google.com/recaptcha/",
  "frame-src 'self' https://accounts.google.com https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "manifest-src 'self'",
  "media-src 'self'",
  "worker-src 'self' blob:",
].join("; ");

/*
  Production preview CSP is stricter.
  Use npm run build + npm run preview for the ZAP scan.
*/
const previewCsp = [
  "default-src 'self'",
  // 'wasm-unsafe-eval' (WebAssembly only, not JS eval) and data: fetches are
  // needed by Google's vector-map label worker; without them map labels fail
  // to draw (2026-12-02).
  "script-src 'self' 'wasm-unsafe-eval' https://www.gstatic.com https://apis.google.com https://accounts.google.com https://www.google.com/recaptcha/ https://maps.googleapis.com https://maps.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https://lh3.googleusercontent.com https://www.gstatic.com https://tile.openstreetmap.org https://firebasestorage.googleapis.com https://maps.googleapis.com https://maps.gstatic.com",
  "connect-src 'self' data: https://firestore.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://accounts.google.com https://apis.google.com https://www.gstatic.com https://valhalla1.openstreetmap.de https://asia-southeast1-vaxtrack-staging.cloudfunctions.net https://asia-southeast1-vaxtrack-bef1b.cloudfunctions.net https://maps.googleapis.com https://places.googleapis.com https://mapsresources-pa.googleapis.com https://maps.gstatic.com https://content-firebaseappcheck.googleapis.com https://www.google.com/recaptcha/",
  "frame-src 'self' https://accounts.google.com https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "manifest-src 'self'",
  "media-src 'self'",
  "worker-src 'self' blob:",
].join("; ");

export default defineConfig({
  plugins: [react()],

  server: {
    headers: {
      ...commonHeaders,
      "Content-Security-Policy": devCsp,
    },
  },

  preview: {
    headers: {
      ...commonHeaders,
      "Content-Security-Policy": previewCsp,
    },
  },
});