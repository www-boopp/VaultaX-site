// VaultaX backend config — Supabase (fresh start, free tier).
// Publishable key is public by design; RLS protects the data.
// Forced update: NO hard-coded APK URL. The UI reads the public
// app_config row key='version_floor' (min_version/latest_version/
// force_update, plus apk_url once Ahmed hosts the new APK) from
// Supabase REST, then calls AndroidBridge.startUpdateDownload(apk_url, versionCode).
// Firebase/Google values are PLACEHOLDERs for Ahmed's NEW projects.
window.VAULTAX_CONFIG = {
  supabaseUrl: 'https://ouddkbaarrcxqvuvjptf.supabase.co',
  supabasePublishableKey: 'sb_publishable_zoRUdNhBEIGEZXjAbJBuZA_oFnqKIcT',
  apiBaseUrl: 'https://ouddkbaarrcxqvuvjptf.supabase.co',
  trustedApiOrigins: ['https://ouddkbaarrcxqvuvjptf.supabase.co'],
  googleWebClientId: '783004850938-v2224l5akup2652gftfqfdfdhgb3bj2k.apps.googleusercontent.com',
  firebase: {
    apiKey: 'AIzaSyAjx-FI-khzxMZzLmy2QfmCgDjz56u0qww',
    appId: '1:783004850938:android:128aa4055a731ed36e8743',
    projectId: 'vaultax',
    messagingSenderId: '783004850938'
  },
// New referral/download links (Ahmed's new GitHub www-boopp/VaultaX).
// NOTE: the repo is private, so these URLs are not publicly reachable yet.
// When a public host is ready (GitHub Pages/Supabase public storage),
// change these two values (or app_config referral_links) only.
  appDownloadUrl: 'https://ouddkbaarrcxqvuvjptf.supabase.co/storage/v1/object/public/releases/VaultaX.apk', // overridable via app_config version_floor.apk_url
  referralLandingUrl: window.location.origin + window.location.pathname.replace(/index\.html$/, 'app.html'),
  termsVersion: '1',
  termsUrl: 'terms.html',
  privacyUrl: 'privacy.html'
};
window.PLYN_CONFIG = window.VAULTAX_CONFIG; // legacy name used by shipped UI
