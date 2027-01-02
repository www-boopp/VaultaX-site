/* ============================================================================
 * VaultaX — Supabase adapter (phase 2, fresh start)
 * ----------------------------------------------------------------------------
 * Replaces the old Apps Script / Cloudflare Worker backend for THIS app only.
 * The shipped UI (app.html) keeps speaking its internal contract:
 *   - plynRawPost(action, body) / plynRawGet(action, params)  (old action names)
 *   - API.request("/v1/...") translation layer inside app.html (unchanged)
 * This file implements every old action against Supabase (Auth + PostgREST
 * tables + security-definer RPCs + private Storage bucket `kyc` + Realtime),
 * returning the exact response shapes the UI already consumes.
 *
 * Load order in app.html:
 *   1. supabase-js v2 (CDN)        -> window.supabase
 *   2. vaultax-supabase.js (this)  -> window.VaultaXSupabase
 *   3. app.html main script        -> defines plynRawPost/plynRawGet as thin
 *                                     delegations to VaultaXSupabase.dispatch
 *
 * CONFIG placeholders Ahmed must fill before go-live:
 *   - GOOGLE OAUTH: provider is NOT configured yet (new Google Cloud web +
 *     Android clients pending). Enable it in Supabase Dashboard ->
 *     Authentication -> Providers -> Google with the NEW client id/secret,
 *     add this page's URL + vaultax://auth-callback to the redirect
 *     allow-list, then set GOOGLE_OAUTH_ENABLED = true below. Until then the
 *     Google button fails gracefully with an Arabic message. The native
 *     Android bridge path (ID token via signInWithIdToken) also needs that
 *     same provider configuration (web client id authorized).
 *   - APP DOWNLOAD URL: set PLYN_CONFIG.appDownloadUrl once the new APK is
 *     hosted (or version_floor.apk_url in app_config). Empty = no download.
 *   - Deposit addresses / support channels live in app_config
 *     (deposit_catalog / support_channels) — never hard-code them here.
 * ==========================================================================*/
(function () {
  "use strict";

  var SUPABASE_URL = "https://ouddkbaarrcxqvuvjptf.supabase.co";
  /* Publishable (anon) key — public client config, safe in the app.
     Row Level Security + RPC guards are the actual security boundary. */
  var SUPABASE_PUBLISHABLE_KEY = "sb_publishable_zoRUdNhBEIGEZXjAbJBuZA_oFnqKIcT";

  /* CONFIG: flip to true only after the new Google provider is enabled in
     the Supabase dashboard (see header). */
  var GOOGLE_OAUTH_ENABLED = true; // Google provider live 2026-12-31, project vaultax
  var GOOGLE_CLIENT_ID = "783004850938-v2224l5akup2652gftfqfdfdhgb3bj2k.apps.googleusercontent.com";

  /* The UI gates several flows on PLYN_CONFIG (apiReady(), terms version,
     referral landing, download URL). Point it at the new backend only. */
  window.PLYN_CONFIG = window.PLYN_CONFIG || {};
  if (!window.PLYN_CONFIG.apiBaseUrl) window.PLYN_CONFIG.apiBaseUrl = SUPABASE_URL;
  if (!window.PLYN_CONFIG.termsVersion) window.PLYN_CONFIG.termsVersion = "1";
  /* New referral/download links on Ahmed's new GitHub (www-boopp/VaultaX),
     replacing the old referral links. The repo is private for now, so the
     public landing/download needs a public host later (Pages or Supabase
     public storage); then change these two defaults (or the app_config
     referral_links row, which the app can read) in one place. */
  if (!window.PLYN_CONFIG.referralLandingUrl) {
    window.PLYN_CONFIG.referralLandingUrl = "https://www-boopp.github.io/VaultaX-site/app.html";
  }
  if (!window.PLYN_CONFIG.appDownloadUrl) {
    window.PLYN_CONFIG.appDownloadUrl = "https://ouddkbaarrcxqvuvjptf.supabase.co/storage/v1/object/public/releases/VaultaX.apk";
  }

  if (!window.supabase || typeof window.supabase.createClient !== "function") {
    /* supabase-js CDN failed (offline first run). Expose a stub so the UI
       shows its normal "service unavailable" states instead of crashing. */
    var unavailable = function () {
      return Promise.reject(Object.assign(new Error("SERVICE_UNAVAILABLE"), { code: "SERVICE_UNAVAILABLE" }));
    };
    window.VaultaXSupabase = {
      client: null, config: { url: SUPABASE_URL }, dispatch: unavailable,
      googleOAuth: unavailable, markNotificationsRead: function () {},
      syncSession: function () { return Promise.resolve(false); }
    };
    return;
  }

  var sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: "implicit"
    }
  });

  /* ---------------------------------------------------------------- helpers */
  function fail(code, arabicMessage, data) {
    var e = new Error(arabicMessage || code);
    e.code = code;
    if (data) e.data = data;
    return e;
  }
  function num(v) { var n = Number(v); return Number.isFinite(n) ? n : 0; }
  function str(v) { return v == null ? "" : String(v); }
  function trim(v) { return str(v).trim(); }
  function isUuid(v) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str(v));
  }
  function clientRef(prefix, given) {
    return trim(given) || prefix + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }
  function domValue(id) {
    try { var el = document.getElementById(id); return el ? trim(el.value) : ""; } catch (_) { return ""; }
  }

  /* Map PostgREST / RPC / Auth errors to the codes + Arabic messages the UI
     already branches on (fund_password_not_set, invalid_code, ...). */
  function mapError(error, fallbackArabic) {
    if (!error) return fail("REQUEST_FAILED", fallbackArabic || "تعذّر إتمام الطلب، حاول مرة أخرى.");
    if (error.code && /[\u0600-\u06FF]/.test(error.message || "")) return error; /* already ours */
    var msg = str(error.message || error.error_description || error);
    var low = msg.toLowerCase();
    var data = {};
    var m;
    if (low.indexOf("fund password is not set") >= 0)
      return fail("fund_password_not_set", "عيّن كلمة سر الأموال أولاً لإتمام هذه العملية.");
    if (low.indexOf("invalid fund password") >= 0)
      return fail("fund_password_incorrect", "كلمة سر الأموال غير صحيحة.");
    if ((m = low.match(/insufficient balance: minimum ([0-9.]+) usdt/))) {
      data.minimumBalanceRequired = Number(m[1]);
      return fail("insufficient_balance",
        "رصيدك غير كافٍ لهذا الكود — المطلوب " + m[1] + " USDT على الأقل.", data);
    }
    if (low.indexOf("insufficient balance") >= 0)
      return fail("insufficient_balance", "رصيدك غير كافٍ لإتمام هذه العملية.");
    if (low.indexOf("active investment plan") >= 0)
      return fail("code_plan_conflict", "لديك خطة استثمار نشطة، وأكواد التداول غير متاحة حتى تنتهي الخطة.");
    if (low.indexOf("invalid code") >= 0 || low.indexOf("code is required") >= 0)
      return fail("invalid_code", "الكود غير صالح، تحقق منه وحاول مرة أخرى.");
    if (low.indexOf("trade codes are currently disabled") >= 0)
      return fail("trade_codes_disabled", "أكواد التداول متوقفة حالياً.");
    if (low.indexOf("recipient not found") >= 0)
      return fail("recipient_not_found", "لم يتم العثور على المستلم، تحقق من معرّف UID.");
    if (low.indexOf("cannot transfer to yourself") >= 0)
      return fail("self_transfer", "لا يمكنك التحويل إلى حسابك نفسه.");
    if (low.indexOf("recipient account is not active") >= 0)
      return fail("recipient_inactive", "حساب المستلم غير نشط حالياً.");
    if (low.indexOf("minimum withdrawal") >= 0) {
      var mm = low.match(/minimum withdrawal is ([0-9.]+)/);
      return fail("minimum_withdrawal",
        "الحد الأدنى للسحب هو " + (mm ? mm[1] : "10") + " USDT.");
    }
    if (low.indexOf("withdrawal is not pending") >= 0)
      return fail("withdrawal_not_pending", "لا يمكن إلغاء هذا الطلب لأنه لم يعد قيد المراجعة.");
    if (low.indexOf("withdrawal not found") >= 0)
      return fail("withdrawal_not_found", "لم يتم العثور على طلب السحب.");
    if (low.indexOf("wallet address is required") >= 0)
      return fail("wallet_required", "أدخل عنوان المحفظة.");
    if (low.indexOf("txid is required") >= 0)
      return fail("txid_required", "أدخل رقم معاملة الإيداع (TXID).");
    if (low.indexOf("amount must be positive") >= 0 || low.indexOf("amount and rate") >= 0)
      return fail("invalid_amount", "أدخل مبلغاً صحيحاً أكبر من صفر.");
    if (low.indexOf("unsupported asset") >= 0 || low.indexOf("assets must differ") >= 0)
      return fail("unsupported_asset", "هذه العملة غير مدعومة.");
    if (low.indexOf("fund password must be at least 6") >= 0)
      return fail("fund_password_too_short", "كلمة سر الأموال يجب أن تكون 6 أحرف على الأقل.");
    if (low.indexOf("account is not active") >= 0)
      return fail("banned", "هذا الحساب غير نشط، تواصل مع الدعم.");
    if (low.indexOf("not authenticated") >= 0 || low.indexOf("jwt") >= 0 ||
        low.indexOf("invalid refresh token") >= 0 || low.indexOf("session") >= 0 && low.indexOf("missing") >= 0)
      return fail("UNAUTHORIZED", "انتهت جلستك، سجّل الدخول مرة أخرى.");
    if (low.indexOf("invalid login credentials") >= 0)
      return fail("invalid_credentials", "البريد الإلكتروني أو كلمة المرور غير صحيحة.");
    if (low.indexOf("email not confirmed") >= 0)
      return fail("email_not_confirmed", "لم يتم تأكيد بريدك الإلكتروني بعد، أدخل رمز التحقق المرسل إليك.");
    if (low.indexOf("user already registered") >= 0 || low.indexOf("already been registered") >= 0)
      return fail("email_taken", "هذا البريد مسجّل مسبقاً، سجّل الدخول أو استعد كلمة المرور.");
    if (low.indexOf("token has expired") >= 0 || low.indexOf("otp") >= 0 && low.indexOf("expired") >= 0)
      return fail("expired", "انتهت صلاحية الرمز، اطلب رمزاً جديداً.");
    if (low.indexOf("invalid") >= 0 && (low.indexOf("token") >= 0 || low.indexOf("otp") >= 0 || low.indexOf("code") >= 0))
      return fail("invalid_code", "الرمز غير صحيح، تحقق منه وحاول مرة أخرى.");
    if (low.indexOf("password") >= 0 && (low.indexOf("weak") >= 0 || low.indexOf("at least") >= 0 || low.indexOf("should be") >= 0))
      return fail("weak_password", "كلمة المرور ضعيفة، استخدم 8 أحرف على الأقل مع حرف ورقم.");
    if (low.indexOf("rate limit") >= 0 || low.indexOf("too many") >= 0 || low.indexOf("over_email_send_rate_limit") >= 0)
      return fail("rate_limited", "تم إرسال رموز كثيرة، انتظر قليلاً ثم حاول مرة أخرى.");
    if (low.indexOf("provider is not enabled") >= 0 || low.indexOf("unsupported provider") >= 0 ||
        low.indexOf("validation_failed") >= 0)
      return fail("google_unavailable", "تسجيل الدخول عبر Google غير متاح حالياً، استخدم البريد الإلكتروني.");
    if (low.indexOf("duplicate key") >= 0 || low.indexOf("unique") >= 0)
      return fail("duplicate", "هذا الطلب مسجّل مسبقاً.");
    if (low.indexOf("failed to fetch") >= 0 || low.indexOf("network") >= 0 || low.indexOf("load failed") >= 0)
      return fail("NETWORK_ERROR", "تعذّر الاتصال، تحقق من الإنترنت وحاول مرة أخرى.");
    return fail(str(error.code || "REQUEST_FAILED"), (fallbackArabic || "تعذّر إتمام الطلب، حاول مرة أخرى.") + (msg ? " (" + msg.slice(0, 160) + ")" : ""));
  }
  function unwrap(result, fallbackArabic) {
    if (result && result.error) throw mapError(result.error, fallbackArabic);
    return result ? result.data : null;
  }

  var sessionCache = null; /* {user, at} — short-lived, auth events invalidate */
  async function currentUser() {
    if (sessionCache && Date.now() - sessionCache.at < 5000) return sessionCache.user;
    var r = await sb.auth.getSession();
    var user = r && r.data && r.data.session ? r.data.session.user : null;
    sessionCache = { user: user, at: Date.now() };
    return user;
  }
  async function requireUser() {
    var user = await currentUser();
    if (!user) throw fail("UNAUTHORIZED", "سجّل الدخول أولاً للمتابعة.");
    return user;
  }

  /* ------------------------------------------------------- profile shaping */
  function referralLink(code) {
    var base = window.PLYN_CONFIG.referralLandingUrl || "";
    if (!base || !code) return "";
    try {
      var url = new URL(base);
      url.searchParams.set("ref", code);
      return url.href;
    } catch (_) { return ""; }
  }
  function withdrawalAddressesObject(raw) {
    /* DB: [{label,asset,network,address}] — UI: {NETWORK: address, ...}
       (savedWithdrawalAddresses / addressDrafts keyed by network). */
    var out = {};
    if (Array.isArray(raw)) {
      raw.forEach(function (e) {
        if (e && e.network && e.address) out[str(e.network)] = str(e.address);
      });
    } else if (raw && typeof raw === "object") {
      Object.keys(raw).forEach(function (k) { if (typeof raw[k] === "string") out[k] = raw[k]; });
    }
    return out;
  }
  function verificationStatusOf(p) {
    var s = str(p && p.kyc_status).toLowerCase();
    if (s === "verified") return "verified";
    if (s === "pending") return "pending";
    if (s === "rejected") return "rejected";
    return "unverified";
  }
  /* Old getProfile/login response shape consumed by plynProfile/plynSummaryData. */
  function oldProfile(p, extra) {
    extra = extra || {};
    return {
      ok: true,
      username: p.username || "",
      email: p.email || "",
      uid: p.uid || "",
      displayName: p.display_name || "",
      avatarUrl: p.avatar_url || "",
      avatarStoredUrl: p.avatar_url || "",
      balance: num(extra.balance != null ? extra.balance : p.balance),
      assetBalances: extra.assetBalances || p.asset_balances || {},
      dailyProfit: num(extra.dailyProfit),
      verificationStatus: verificationStatusOf(p),
      verificationNote: p.kyc_reject_reason || p.kyc_note || "",
      verifiedAt: p.kyc_verified_at || "",
      country: "", residence: "",
      accountStatus: p.banned ? "banned" : (p.status || "active"),
      banned: p.banned === true || p.status !== "active",
      referralCode: p.referral_code || "",
      referralLink: referralLink(p.referral_code),
      teamCount: num(extra.teamCount),
      teamEarnings: num(p.team_earnings),
      invitedBy: "", invitedByName: "", inviteCode: "",
      fundPasswordEnabled: extra.hasFundPassword === true || p.has_fund_password === true,
      twoFactorEnabled: p.two_factor_enabled === true,
      withdrawalAddresses: withdrawalAddressesObject(p.withdrawal_addresses),
      createdAt: p.created_at || ""
    };
  }
  async function fetchMyProfile() {
    var data = unwrap(await sb.rpc("get_my_profile"), "تعذّر تحميل حسابك.");
    if (!data) throw fail("profile_not_found", "لم يتم العثور على حسابك، تواصل مع الدعم.");
    return data; /* profiles row + balance + asset_balances + has_fund_password */
  }
  async function assertNotBanned(p) {
    if (p && (p.banned === true || (p.status && p.status !== "active"))) {
      try { await sb.auth.signOut(); } catch (_) {}
      sessionCache = null;
      throw fail("banned", "هذا الحساب غير نشط، تواصل مع الدعم.");
    }
  }
  function saveIdentityFromProfile(p) {
    try {
      if (typeof window.plynSaveIdentity === "function") {
        window.plynSaveIdentity({ username: p.username, email: p.email, uid: p.uid });
      } else {
        localStorage.setItem("plyn_identity_v1",
          JSON.stringify({ username: p.username, email: p.email, uid: p.uid }));
      }
      if (typeof window.plynStoreToken === "function") window.plynStoreToken(p.username);
      else localStorage.setItem("plyn_session_token_v1", p.username);
    } catch (_) {}
  }
  function clearIdentity() {
    try {
      if (typeof window.plynSaveIdentity === "function") window.plynSaveIdentity(null);
      else localStorage.removeItem("plyn_identity_v1");
      if (typeof window.plynStoreToken === "function") window.plynStoreToken(null);
      else localStorage.removeItem("plyn_session_token_v1");
    } catch (_) {}
  }

  /* ------------------------------------------------------------ app_config */
  var configCache = null; /* {at, rows: {key: value}} */
  async function fetchAppConfig(force) {
    if (!force && configCache && Date.now() - configCache.at < 60000) return configCache.rows;
    var rows = unwrap(
      await sb.from("app_config").select("key,value").eq("is_public", true),
      "تعذّر تحميل إعدادات التطبيق.");
    var map = {};
    (rows || []).forEach(function (r) { map[r.key] = r.value; });
    configCache = { at: Date.now(), rows: map };
    return map;
  }
  /* UI network names (WALLET_NETWORKS) vs seed catalog names. */
  var NETWORK_TO_UI = { BTC: "BITCOIN", SOL: "SOLANA", XRP: "XRP_LEDGER" };
  function uiNetwork(n) { return NETWORK_TO_UI[str(n).toUpperCase()] || str(n).toUpperCase(); }
  function depositCatalogEntries(cfg) {
    var cat = cfg && cfg.deposit_catalog;
    var out = [];
    if (!cat || !Array.isArray(cat.assets)) return out;
    cat.assets.forEach(function (a) {
      (a.networks || []).forEach(function (n) {
        var address = trim(n.address);
        if (n.enabled !== true || !address) return; /* disabled/empty = hidden */
        out.push({
          asset: str(a.asset).toUpperCase(),
          network: uiNetwork(n.network),
          address: address,
          memo: str(n.memo || "")
        });
      });
    });
    return out;
  }
  function versionCode(v) {
    /* "1.0.114" -> 114 (UI compares numeric codes, label v1.0.<code>). */
    if (typeof v === "number") return v;
    var parts = str(v).split(".");
    var last = Number(parts[parts.length - 1]);
    return Number.isFinite(last) ? last : 0;
  }
  async function appConfigAction() {
    var cfg = await fetchAppConfig(true);
    var flags = cfg.feature_flags || {};
    var floor = cfg.version_floor || {};
    var plansCfg = cfg.auto_invest_plans || {};
    var planList = Array.isArray(plansCfg.plans) ? plansCfg.plans : [];
    var opsPlans = {};
    ["d15", "d30", "m3"].forEach(function (code) {
      var found = planList.filter(function (p) { return p.id === code; })[0] || {};
      opsPlans[code] = {
        minAmount: num(found.min_amount) || undefined,
        dailyRate: num(plansCfg.daily_rate) || 0.15
      };
    });
    var support = cfg.support_channels || {};
    var supportChannels = [];
    if (Array.isArray(support.channels)) {
      /* Admin-managed list: paused (enabled:false) channels are hidden,
         custom channels become https links. Empty = no support channels. */
      support.channels.forEach(function (c, i) {
        if (!c || c.enabled === false) return;
        var type = trim(c.type).toLowerCase();
        if (type === "custom") type = "link";
        if (["email", "whatsapp", "telegram", "link"].indexOf(type) < 0) return;
        var value = trim(c.value);
        if (!value) return;
        if (type === "whatsapp") value = value.replace(/\D/g, "");
        if (type === "telegram") value = value.replace(/^@/, "");
        supportChannels.push({
          id: trim(c.id) || (type + "-" + i), type: type,
          label: trim(c.label) || type, value: value,
          display: trim(c.display) || value
        });
      });
    } else {
      if (trim(support.email)) supportChannels.push(
        { id: "email", type: "email", label: "Email", value: trim(support.email), display: trim(support.email) });
      if (trim(support.whatsapp)) supportChannels.push(
        { id: "whatsapp", type: "whatsapp", label: "WhatsApp",
          value: trim(support.whatsapp).replace(/\D/g, ""),
          display: trim(support.whatsapp_display) || trim(support.whatsapp) });
      if (trim(support.telegram)) supportChannels.push(
        { id: "telegram", type: "telegram", label: "Telegram",
          value: trim(support.telegram).replace(/^@/, ""), display: trim(support.telegram) });
    }

    var entries = depositCatalogEntries(cfg);
    var depositAddresses = {};
    entries.forEach(function (e) {
      depositAddresses[e.asset] = depositAddresses[e.asset] || {};
      depositAddresses[e.asset][e.network] = e.address;
    });
    var identity = null;
    try { identity = JSON.parse(localStorage.getItem("plyn_identity_v1") || "null"); } catch (_) {}

    return {
      ok: true,
      username: (identity && identity.username) || "public",
      latestVersion: versionCode(floor.latest_version),
      minVersion: floor.force_update === true ? versionCode(floor.min_version) : 0,
      apkUrl: trim(floor.apk_url || window.PLYN_CONFIG.appDownloadUrl || ""),
      featureFlagsResolved: {
        tradeCodes: flags.trade_codes !== false,
        plans: flags.auto_invest !== false,
        transfer: flags.transfers !== false,
        withdraw: flags.withdrawals !== false,
        deposit: flags.deposits !== false,
        swap: flags.swaps !== false,
        markets: true,
        depositConfirm: (cfg.deposit_confirm_button || {}).visible === true
      },
      opsConfig: {
        minWithdrawal: num((cfg.withdrawal || {}).min_amount || cfg.withdrawal_min_usdt) || 10,
        plans: opsPlans
        /* codes.recommended/vip display defaults stay in the UI; the real
           per-code minimum/rate are enforced server-side by submit_trade_code. */
      },
      supportChannels: supportChannels,
      depositCatalog: entries,
      depositAddresses: depositAddresses,
      referralRates: cfg.referral_rates || null,
      dailyPush: cfg.daily_push || null
    };
  }

  /* ------------------------------------------------------- history shaping */
  function ts(v) { return v || ""; }
  function mapDeposit(d) {
    return {
      id: d.id, clientReference: d.client_reference || "", reference: d.client_reference || "",
      transactionNumber: d.operation_number ? String(d.operation_number) : "",
      txid: d.txid || "", amount: num(d.amount), asset: d.asset || "USDT",
      network: d.network || "", networkLabel: d.network_label || d.network || "",
      depositAddress: d.deposit_address || "", address: d.deposit_address || "",
      status: d.status || "", statusCode: d.status || "",
      timestamp: ts(d.created_at), createdAt: ts(d.created_at), completedAt: ts(d.completed_at)
    };
  }
  function mapWithdrawal(w) {
    return {
      id: w.id, clientReference: w.client_reference || "", reference: w.client_reference || "",
      transactionNumber: w.operation_number ? String(w.operation_number) : "",
      amount: num(w.amount), asset: w.asset || "USDT", network: w.network || "",
      networkLabel: w.network || "", walletAddress: w.wallet_address || "",
      wallet: w.wallet_address || "", address: w.wallet_address || "",
      txid: w.txid || "", networkFee: num(w.network_fee),
      status: w.status || "", statusCode: w.status || "",
      timestamp: ts(w.created_at), createdAt: ts(w.created_at), processedAt: ts(w.processed_at),
      sortKey: Date.parse(w.created_at) || 0
    };
  }
  function mapTransfer(t, myId) {
    var incoming = t.to_user_id === myId;
    return {
      id: t.id, clientReference: t.client_reference || "", reference: t.client_reference || "",
      transactionNumber: t.operation_number ? String(t.operation_number) : "",
      direction: incoming ? "in" : "out",
      fromUsername: incoming ? (t.from_uid || "") : "",
      toUsername: incoming ? "" : (t.to_uid || ""),
      fromUid: t.from_uid || "", toUid: t.to_uid || "",
      amount: num(t.amount), asset: t.asset || "USDT", note: t.note || "",
      status: t.status || "completed", statusCode: t.status || "completed",
      timestamp: ts(t.created_at), createdAt: ts(t.created_at)
    };
  }
  function mapSwap(s) {
    return {
      id: s.id, clientReference: s.client_reference || "", reference: s.client_reference || "",
      transactionNumber: s.operation_number ? String(s.operation_number) : "",
      fromAsset: s.from_asset, toAsset: s.to_asset,
      fromAmount: num(s.from_amount), toAmount: num(s.to_amount), rate: num(s.rate),
      status: s.status || "completed", statusCode: s.status || "completed",
      timestamp: ts(s.created_at), createdAt: ts(s.created_at)
    };
  }
  function mapTradeCode(c) {
    return {
      id: c.id, clientReference: c.client_reference || "", code: c.code || "",
      transactionNumber: c.operation_number ? String(c.operation_number) : "",
      rewardAmount: num(c.reward_amount), status: c.status || "pending",
      statusCode: c.status || "pending", tier: c.tier || "", category: c.category || "",
      balanceSnapshot: num(c.balance_snapshot), minimumBalanceRequired: num(c.min_balance),
      profitRuleRate: num(c.profit_rate), pair: c.pair || "", coin: c.coin || "",
      coinName: c.coin_name || c.coin || "", direction: c.direction || "",
      entryPrice: num(c.entry_price), closePrice: num(c.close_price),
      timestamp: ts(c.created_at), createdAt: ts(c.created_at), appliedAt: ts(c.applied_at || c.created_at)
    };
  }
  function mapPlan(p) {
    return {
      id: p.id, planId: p.id, clientReference: p.client_reference || "",
      transactionNumber: p.operation_number ? String(p.operation_number) : "",
      planCode: p.plan_code, coin: "XAUUSD", name: "",
      amount: num(p.amount), asset: p.asset || "USDT",
      durationDays: num(p.duration_days), days: num(p.duration_days),
      rate: num(p.daily_rate), dailyProfit: num(p.daily_profit),
      startAt: ts(p.start_at), endAt: ts(p.end_at), nextPayoutAt: ts(p.next_payout_at),
      paidDays: num(p.paid_days), paidProfit: num(p.paid_profit),
      status: p.status || "", statusCode: p.status || "",
      createdAt: ts(p.created_at)
    };
  }
  function mapPayout(p) {
    return {
      id: p.id, planId: p.plan_id, dayNumber: num(p.day_number),
      transactionNumber: p.operation_number ? String(p.operation_number) : "",
      amount: num(p.amount), rate: num(p.rate), principal: num(p.principal),
      asset: p.asset || "USDT", status: p.status || "", statusCode: p.status || "",
      scheduledAt: ts(p.scheduled_at), paidAt: ts(p.paid_at), createdAt: ts(p.created_at)
    };
  }
  async function fetchHistory(userId, limit) {
    var lim = limit || 100;
    var q = function (table, col) {
      return sb.from(table).select("*").eq(col || "user_id", userId)
        .order("created_at", { ascending: false }).limit(lim);
    };
    var results = await Promise.all([
      q("deposits"), q("withdrawals"),
      sb.from("transfers").select("*")
        .or("from_user_id.eq." + userId + ",to_user_id.eq." + userId)
        .order("created_at", { ascending: false }).limit(lim),
      q("swaps"), q("trade_codes")
    ]);
    return {
      deposits: (unwrap(results[0]) || []).map(mapDeposit),
      withdrawals: (unwrap(results[1]) || []).map(mapWithdrawal),
      transfers: (unwrap(results[2]) || []).map(function (t) { return mapTransfer(t, userId); }),
      swaps: (unwrap(results[3]) || []).map(mapSwap),
      codes: (unwrap(results[4]) || []).map(mapTradeCode)
    };
  }
  async function fetchInbox(userId) {
    var rows = unwrap(await sb.from("notifications_inbox")
      .select("id,title,body,kind,data,is_read,created_at")
      .eq("user_id", userId).order("created_at", { ascending: false }).limit(100)) || [];
    return rows.map(function (n) {
      var data = n.data && typeof n.data === "object" ? n.data : {};
      return {
        id: n.id, title: n.title || "", body: n.body || "",
        kind: n.kind || data.type || "general", type: data.type || n.kind || "general",
        screen: data.screen || "", channel: data.channel || "",
        read: n.is_read === true, createdAt: ts(n.created_at)
      };
    });
  }
  async function dailyProfit(userId) {
    /* Today's credited profit (Asia/Damascus day) from the ledger. */
    try {
      var now = new Date();
      var damascus = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Damascus" }));
      var offsetMs = now.getTime() - damascus.getTime();
      var startLocal = new Date(damascus.getFullYear(), damascus.getMonth(), damascus.getDate());
      var startUtc = new Date(startLocal.getTime() + offsetMs).toISOString();
      var rows = unwrap(await sb.from("balance_adjustments")
        .select("amount,kind,created_at").eq("user_id", userId).eq("asset", "USDT")
        .in("kind", ["trade_code_reward", "auto_invest_payout", "referral_reward"])
        .gte("created_at", startUtc).limit(500)) || [];
      return rows.reduce(function (sum, r) { return sum + num(r.amount); }, 0);
    } catch (_) { return 0; }
  }
  /* Invitees come from profiles.invited_by via get_my_team (visible from
     signup, names included); reward totals ride along from referrals. */
  async function fetchTeamMembers() {
    try {
      var r = await sb.rpc("get_my_team");
      if (r.error || !Array.isArray(r.data)) return [];
      return r.data.map(function (m) {
        return {
          id: m.member_id || "", memberId: m.member_id || "",
          username: m.username || "", displayName: m.display_name || "",
          name: m.display_name || m.username || "", uid: m.uid || "",
          level: num(m.level) || 1,
          rewardAmount: num(m.reward_total), rewardTotal: num(m.reward_total),
          depositAmount: num(m.deposit_total), depositTotal: num(m.deposit_total),
          asset: "USDT",
          joinedAt: ts(m.joined_at), createdAt: ts(m.joined_at)
        };
      });
    } catch (_) { return []; }
  }
  async function teamCount(userId) {
    var members = await fetchTeamMembers();
    return members.filter(function (m) { return m.level === 1; }).length;
  }

  /* ------------------------------------------------------------------ auth */
  function pendingSignupStore(v) {
    try {
      if (v) sessionStorage.setItem("vaultax_pending_signup", JSON.stringify(v));
      else sessionStorage.removeItem("vaultax_pending_signup");
    } catch (_) {}
  }
  function pendingSignupRead() {
    try { return JSON.parse(sessionStorage.getItem("vaultax_pending_signup") || "null"); }
    catch (_) { return null; }
  }
  /* Referral auto-attach (Google/OAuth has no signup metadata):
     if this account has no inviter yet and an invite code was captured
     from the invite link (plynRef), claim it server-side once and clear
     the stored code on success. Runs on direct login AND on session
     restore / OAuth return (syncSession boot path). */
  async function claimPendingReferral(p) {
    try {
      var savedRef = trim(localStorage.getItem("plynRef"));
      if (savedRef && p && !p.invited_by) {
        var claimed = await sb.rpc("claim_referral", { p_code: savedRef });
        if (!claimed.error && claimed.data === true) {
          try { localStorage.removeItem("plynRef"); } catch (_) {}
          return await fetchMyProfile();
        }
      }
    } catch (_) {}
    return p;
  }
  async function profileAfterAuth() {
    var p = await claimPendingReferral(await fetchMyProfile());
    await assertNotBanned(p);
    saveIdentityFromProfile(p);
    startRealtime(p.id);
    return p;
  }

  var actions = {};

  /* Signup step 1 (OTP-first, ordered by احمد): the email code is sent
     before any password exists. Username may be Arabic or any language.
     The password is set in completeRegistration after code verification. */
  actions.sendRegisterCode = async function (body) {
    var email = trim(body.email).toLowerCase();
    var username = trim(body.username) || domValue("welcomeUsername");
    var ref = trim(body.ref) || domValue("welcomeInviteCode") || (function(){try{return trim(localStorage.getItem("plynRef"))}catch(_){return ""}})();
    if (!username) throw fail("USERNAME_REQUIRED", "أدخل اسم المستخدم أولاً ثم اطلب الرمز.");
    if (!/^[\p{L}\p{N}_.-]{3,24}$/u.test(username))
      throw fail("username_invalid",
        "اسم المستخدم يجب أن يتكون من 3 إلى 24 حرفاً أو رقماً، ويمكن استخدام النقطة والشرطة والشرطة السفلية.");
    var termsEl = null;
    try { termsEl = document.getElementById("welcomeTermsAccepted"); } catch (_) {}
    var lang = "ar";
    try { lang = (document.documentElement.lang || "ar").slice(0, 2); } catch (_) {}

    /* Keep the honest messages: confirmed email / taken username. */
    try {
      var reg = await sb.rpc("email_is_registered", { p_email: email });
      if (!reg.error && reg.data === true)
        throw fail("email_taken", "هذا البريد مسجّل مسبقاً، سجّل الدخول أو استعد كلمة المرور.");
      var taken = await sb.rpc("username_is_taken", { p_username: username, p_email: email });
      if (!taken.error && taken.data === true)
        throw fail("username_taken", "اسم المستخدم مستخدم مسبقاً، اختر اسماً آخر.");
    } catch (e) {
      if (e && (e.code === "email_taken" || e.code === "username_taken")) throw e;
      /* Helper unavailable: continue; server constraints still protect. */
    }

    var result = await sb.auth.signInWithOtp({
      email: email,
      options: {
        shouldCreateUser: true,
        data: {
          username: username,
          display_name: username,
          invited_by_referral_code: ref || undefined,
          terms_accepted: !!(termsEl && termsEl.checked),
          language: lang
        }
      }
    });
    if (result.error) throw mapError(result.error, "تعذّر إرسال رمز التحقق.");
    pendingSignupStore({ email: email, username: username, ref: ref });
    return { ok: true, accepted: true, cooldownSeconds: 60 };
  };

  /* Verify the signup code. New codes are email OTP; "signup" is a
     fallback for accounts started under the old password-first flow. */
  async function verifySignupOtp(email, code) {
    var result = await sb.auth.verifyOtp({ email: email, token: code, type: "email" });
    if (!result.error) return result;
    var legacy = await sb.auth.verifyOtp({ email: email, token: code, type: "signup" });
    return legacy.error ? result : legacy;
  }

  actions.verifyRegisterCode = async function (body) {
    var email = trim(body.email).toLowerCase();
    var code = trim(body.code);
    var existing = await currentUser();
    if (existing && trim(existing.email).toLowerCase() === email) {
      return { ok: true, verificationToken: code, expiresInSeconds: 600 };
    }
    var result = await verifySignupOtp(email, code);
    if (result.error) throw mapError(result.error, "رمز التحقق غير صحيح أو منتهي الصلاحية.");
    sessionCache = null;
    return { ok: true, verificationToken: code, expiresInSeconds: 600 };
  };

  actions.completeRegistration = async function (body) {
    var email = trim(body.email).toLowerCase();
    var code = trim(body.code);
    var password = str(body.password);
    if (!password || password.length < 8 || !/[\p{L}]/u.test(password) || !/[0-9]/.test(password))
      throw fail("weak_password", "كلمة المرور يجب أن تكون 8 أحرف على الأقل مع حرف ورقم.");
    var passwordAlreadySet = false;
    var user = await currentUser();
    if (!user || trim(user.email).toLowerCase() !== email) {
      if (code) {
        var v = await verifySignupOtp(email, code);
        if (v.error) {
          /* Already confirmed earlier: fall back to password sign-in. */
          var s = await sb.auth.signInWithPassword({ email: email, password: password });
          if (s.error) throw mapError(v.error, "رمز التحقق غير صحيح أو منتهي الصلاحية.");
          passwordAlreadySet = true;
        }
        sessionCache = null;
      } else {
        var s2 = await sb.auth.signInWithPassword({ email: email, password: password });
        if (s2.error) throw mapError(s2.error, "تعذّر إكمال إنشاء الحساب.");
        passwordAlreadySet = true;
        sessionCache = null;
      }
    }
    /* OTP-first: set the chosen password now that the email is verified. */
    if (!passwordAlreadySet) {
      var upd = await sb.auth.updateUser({ password: password });
      if (upd.error) {
        var low = str(upd.error.message).toLowerCase();
        if (low.indexOf("different from the old") < 0 && low.indexOf("same as") < 0)
          throw mapError(upd.error, "تعذّر تعيين كلمة المرور.");
      }
    }
    var p = await profileAfterAuth();
    /* Terms may have been ticked after the code was sent. */
    if (body.acceptTerms === true && p.terms_accepted !== true) {
      try {
        await sb.from("profiles")
          .update({ terms_accepted: true, terms_accepted_at: new Date().toISOString() })
          .eq("id", p.id);
      } catch (_) {}
    }
    pendingSignupStore(null);
    return oldProfile(p, { balance: p.balance, assetBalances: p.asset_balances, hasFundPassword: p.has_fund_password });
  };

  actions.requestPasswordReset = async function (body) {
    var email = trim(body.email).toLowerCase();
    try { sessionStorage.setItem("vaultax_pending_reset", email); } catch (_) {}
    var redirectTo = undefined;
    try {
      if (/^https?:$/.test(location.protocol)) redirectTo = location.origin + location.pathname;
    } catch (_) {}
    var result = await sb.auth.resetPasswordForEmail(email, { redirectTo: redirectTo });
    if (result.error) throw mapError(result.error, "تعذّر إرسال رمز الاستعادة.");
    return { ok: true, accepted: true, cooldownSeconds: 60 };
  };
  actions.verifyResetCode = async function (body) {
    var result = await sb.auth.verifyOtp({
      email: trim(body.email).toLowerCase(), token: trim(body.code), type: "recovery"
    });
    if (result.error) throw mapError(result.error, "رمز التحقق غير صحيح أو منتهي الصلاحية.");
    sessionCache = null;
    return { ok: true, verificationToken: trim(body.code), expiresInSeconds: 600 };
  };
  actions.completePasswordReset = async function (body) {
    var email = trim(body.email).toLowerCase();
    var user = await currentUser();
    if (!user || trim(user.email).toLowerCase() !== email) {
      var v = await sb.auth.verifyOtp({ email: email, token: trim(body.code), type: "recovery" });
      if (v.error) throw mapError(v.error, "رمز التحقق غير صحيح أو منتهي الصلاحية.");
      sessionCache = null;
    }
    var result = await sb.auth.updateUser({ password: str(body.newPassword) });
    if (result.error) throw mapError(result.error, "تعذّر تعيين كلمة المرور الجديدة.");
    /* Old flow returns to the login screen; end the recovery session. */
    try { await sb.auth.signOut(); } catch (_) {}
    sessionCache = null;
    clearIdentity();
    stopRealtime();
    try { sessionStorage.removeItem("vaultax_pending_reset"); } catch (_) {}
    return { ok: true, reset: true };
  };

  actions.login = async function (body) {
    var email = trim(body.email);
    if (email.indexOf("@") < 0) {
      /* GAP: no username->email lookup RPC exists yet (profiles are not
         anon-readable). Needs a security-definer resolve_login_email RPC. */
      throw fail("username_login_unavailable",
        "سجّل الدخول ببريدك الإلكتروني حالياً، تسجيل الدخول باسم المستخدم غير متاح بعد.");
    }
    var result = await sb.auth.signInWithPassword({
      email: email.toLowerCase(), password: str(body.password)
    });
    if (result.error) throw mapError(result.error, "تعذّر تسجيل الدخول.");
    sessionCache = null;
    try {
      sessionStorage.removeItem("vaultax_pending_reset");
      sessionStorage.removeItem("vaultax_pending_signup");
    } catch (_) {}
    var p = await profileAfterAuth();
    return oldProfile(p, { balance: p.balance, assetBalances: p.asset_balances, hasFundPassword: p.has_fund_password });
  };

  actions.googleLogin = async function (body) {
    var credential = trim(body.credential);
    if (!credential) {
      var oauth = await googleOAuth(body.ref);
      return { ok: true, redirecting: oauth.redirecting === true };
    }
    /* Native Android bridge ID token. Needs the Google provider configured
       in Supabase with the new web client id authorized (see header). */
    var result = await sb.auth.signInWithIdToken({ provider: "google", token: credential });
    if (result.error) throw mapError(result.error,
      "تسجيل الدخول عبر Google غير متاح حالياً، استخدم البريد الإلكتروني.");
    sessionCache = null;
    var p = await profileAfterAuth();
    var out = oldProfile(p, { balance: p.balance, assetBalances: p.asset_balances, hasFundPassword: p.has_fund_password });
    out.isNewUser = !!(p.created_at && Date.now() - Date.parse(p.created_at) < 5 * 60 * 1000);
    return out;
  };

  async function googleOAuth(ref) {
    if (!GOOGLE_OAUTH_ENABLED) {
      throw fail("google_unavailable",
        "تسجيل الدخول عبر Google غير متاح حالياً، استخدم البريد الإلكتروني.");
    }
    try { if (ref) localStorage.setItem("plynRef", trim(ref)); } catch (_) {}
    var redirectTo = undefined;
    try {
      if (/^https?:$/.test(location.protocol)) redirectTo = location.origin + location.pathname;
    } catch (_) {}
    var result = await sb.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: redirectTo,
        queryParams: { prompt: "select_account" }
      }
    });
    if (result.error) throw mapError(result.error,
      "تسجيل الدخول عبر Google غير متاح حالياً، استخدم البريد الإلكتروني.");
    return { redirecting: true, url: result.data && result.data.url };
  }

  /* No server equivalent yet — fail honestly, never fake success. */
  var notAvailable = function (arabic) {
    return async function () { throw fail("NOT_AVAILABLE", arabic); };
  };
  actions.verifyTwoFactorLogin = notAvailable("التحقق بخطوتين غير متاح حالياً.");
  actions.setTwoFactor = notAvailable("التحقق بخطوتين غير متاح حالياً.");
  actions.redeemLoginCode = notAvailable("رمز تسجيل الدخول غير متاح حالياً، سجّل الدخول ببريدك وكلمة المرور.");
  actions.createLoginCode = notAvailable("رمز تسجيل الدخول غير متاح حالياً.");
  /* account-actions Edge Function (0033): fund-password reset by emailed
     code + delete account. Server verifies everything; Arabic error
     messages from the function are shown as-is. */
  async function accountAction(payload) {
    await requireUser();
    var r = await sb.functions.invoke("account-actions", { body: payload });
    if (r.error) {
      var msg = "";
      try {
        var ctx = r.error.context;
        if (ctx && typeof ctx.json === "function") {
          var j = await ctx.json();
          msg = (j && j.error) || "";
        }
      } catch (_) {}
      throw fail("ACCOUNT_ACTION_FAILED",
        msg || "تعذّر إتمام الطلب، حاول مرة أخرى.");
    }
    return r.data || { ok: true };
  }
  actions.requestFundPasswordReset = async function () {
    var out = await accountAction({ action: "request_fund_reset" });
    return { ok: true, sent: out.sent === true };
  };
  actions.resetFundPassword = async function (body) {
    await accountAction({
      action: "reset_fund_password",
      code: trim(body.code),
      new_fund_password: str(body.newFundPassword || body.new_fund_password)
    });
    return { ok: true, fundPasswordEnabled: true };
  };
  actions.deleteAccount = async function (body) {
    var out = await accountAction({
      action: "delete_account",
      password: str(body.password)
    });
    try { await sb.auth.signOut(); } catch (_) {}
    sessionCache = null;
    return { ok: true, deleted: out.deleted === true };
  };
  actions.activateAutoInvestPlan = async function (body) {
    await requireUser();
    var row = unwrap(await sb.rpc("join_auto_invest_plan", {
      p_plan_code: String(body.planCode || body.plan_code || body.planId || ""),
      p_amount: Number(body.amount),
      p_client_reference: body.clientReference || null
    }), "تعذّر تفعيل الخطة.");
    return { ok: true, message: "تم تفعيل الخطة بنجاح.", plan: row };
  };
  actions.cancelWithdrawal = async function (body) {
    await requireUser();
    var ref = trim(body.clientReference);
    var row = unwrap(await sb.rpc("cancel_withdrawal", {
      p_client_reference: ref || null,
      p_withdrawal_id: isUuid(ref) ? ref : null
    }), "تعذّر إلغاء طلب السحب.");
    return {
      ok: true, status: row.status || "cancelled",
      alreadyCancelled: row.already_cancelled === true,
      clientReference: row.client_reference || ref
    };
  };

  /* ------------------------------------------------------- account / money */
  actions.getProfile = async function () {
    await requireUser();
    var p = await fetchMyProfile();
    await assertNotBanned(p);
    var counts = await Promise.all([teamCount(p.id), dailyProfit(p.id)]);
    return oldProfile(p, {
      balance: p.balance, assetBalances: p.asset_balances,
      hasFundPassword: p.has_fund_password, teamCount: counts[0], dailyProfit: counts[1]
    });
  };
  actions.getBalance = async function () {
    await requireUser();
    var p = await fetchMyProfile();
    return { ok: true, balance: num(p.balance), assetBalances: p.asset_balances || {},
             dailyProfit: await dailyProfit(p.id) };
  };
  actions.getAccountSummary = async function (body) {
    var user = await requireUser();
    var light = body && (body.light === "1" || body.light === true);
    var p = await fetchMyProfile();
    await assertNotBanned(p);
    saveIdentityFromProfile(p);
    var parts = await Promise.all([
      light ? Promise.resolve({ deposits: [], withdrawals: [], transfers: [], swaps: [], codes: [] })
            : fetchHistory(user.id, 100),
      fetchInbox(user.id),
      dailyProfit(user.id),
      teamCount(user.id),
      fetchTeamMembers()
    ]);
    var history = parts[0];
    var profile = oldProfile(p, {
      balance: p.balance, assetBalances: p.asset_balances,
      hasFundPassword: p.has_fund_password, dailyProfit: parts[2], teamCount: parts[3]
    });
    return {
      ok: true, light: light, profile: profile,
      deposits: history.deposits, withdrawals: history.withdrawals,
      transfers: history.transfers, swaps: history.swaps, codes: history.codes,
      inbox: { items: parts[1] }, notifications: parts[1],
      dailyProfit: parts[2],
      referral: {
        code: p.referral_code || "", referralCode: p.referral_code || "",
        link: referralLink(p.referral_code), referralLink: referralLink(p.referral_code),
        teamCount: parts[3], teamEarnings: num(p.team_earnings),
        username: p.username || "", inviter: null,
        totals: { members: parts[3], earnings: num(p.team_earnings) }, members: parts[4] || []
      },
      verification: {
        status: verificationStatusOf(p), note: p.kyc_reject_reason || p.kyc_note || "",
        country: "", residence: "", verifiedAt: p.kyc_verified_at || "",
        username: p.username || "", email: p.email || "", uid: p.uid || ""
      },
      security: {
        fundPasswordEnabled: p.has_fund_password === true,
        twoFactor: p.two_factor_enabled === true,
        twoFactorEnabled: p.two_factor_enabled === true,
        withdrawalAddresses: withdrawalAddressesObject(p.withdrawal_addresses)
      }
    };
  };
  actions.getHistory = async function () {
    var user = await requireUser();
    var h = await fetchHistory(user.id, 100);
    return { ok: true, deposits: h.deposits };
  };
  actions.getHistoryOnly = async function () {
    var user = await requireUser();
    var h = await fetchHistory(user.id, 100);
    return { ok: true, deposits: h.deposits, withdrawals: h.withdrawals,
             transfers: h.transfers, swaps: h.swaps, codes: h.codes };
  };
  actions.getWithdrawals = async function () {
    var user = await requireUser();
    var rows = unwrap(await sb.from("withdrawals").select("*").eq("user_id", user.id)
      .order("created_at", { ascending: false }).limit(100)) || [];
    return { ok: true, withdrawals: rows.map(mapWithdrawal) };
  };
  actions.getTransfers = async function () {
    var user = await requireUser();
    var rows = unwrap(await sb.from("transfers").select("*")
      .or("from_user_id.eq." + user.id + ",to_user_id.eq." + user.id)
      .order("created_at", { ascending: false }).limit(100)) || [];
    return { ok: true, transfers: rows.map(function (t) { return mapTransfer(t, user.id); }) };
  };
  actions.getSwaps = async function () {
    var user = await requireUser();
    var rows = unwrap(await sb.from("swaps").select("*").eq("user_id", user.id)
      .order("created_at", { ascending: false }).limit(100)) || [];
    return { ok: true, swaps: rows.map(mapSwap) };
  };
  actions.getCodes = async function () {
    var user = await requireUser();
    var rows = unwrap(await sb.from("trade_codes").select("*").eq("user_id", user.id)
      .order("created_at", { ascending: false }).limit(100)) || [];
    return { ok: true, codes: rows.map(mapTradeCode) };
  };
  actions.getTeam = async function () {
    await requireUser();
    var p = await fetchMyProfile();
    var members = await fetchTeamMembers();
    var l1 = members.filter(function (m) { return m.level === 1; }).length;
    return {
      ok: true, username: p.username || "",
      referralCode: p.referral_code || "", referralLink: referralLink(p.referral_code),
      inviter: "",
      totals: { members: l1, earnings: num(p.team_earnings) },
      members: members
    };
  };
  actions.resolveRef = async function (body) {
    /* GAP: referral-code lookup needs a public RPC; signup itself resolves
       the inviter server-side in handle_new_user, so this is display-only. */
    return { ok: true, found: false, ref: trim(body.ref) };
  };
  actions.getUserByUID = async function (body) {
    await requireUser();
    var uid = trim(body.uid);
    /* Own row is readable; other users are not (RLS). transfer_by_uid
       resolves the recipient server-side, so the transfer still works —
       the quote simply cannot show the recipient's username yet.
       GAP: needs a lookup_user_by_uid RPC returning username only. */
    var rows = unwrap(await sb.from("profiles").select("username,uid")
      .eq("uid", uid).limit(1)) || [];
    if (rows.length) return { ok: true, found: true, username: rows[0].username, uid: rows[0].uid };
    return { ok: true, found: false, username: "", uid: uid };
  };

  actions.createDeposit = async function (body) {
    await requireUser();
    /* Old Sheets flow, preserved exactly: every press of "تم الإيداع"
       registers a pending deposit request (the screen sends amount=1 as a
       placeholder and no TXID; the admin edits the amount on approval).
       Silent for the user; the server alerts only the Admin app. No balance
       changes until admin approval. */
    var row = unwrap(await sb.rpc("request_deposit", {
      p_amount: num(body.amount) > 0 ? num(body.amount) : 1,
      p_asset: trim(body.asset) || "USDT",
      p_network: trim(body.network) || null,
      p_txid: trim(body.txid) || null,
      p_client_reference: clientRef("PLYN-DEP-", body.clientReference),
      p_deposit_address: trim(body.depositAddress || body.address) || null
    }), "تعذّر تسجيل طلب الإيداع.");
    return { ok: true, registered: true, status: row.status || "pending",
             clientReference: row.client_reference || "", deposit: mapDeposit(row) };
  };

  async function saveWithdrawalAddress(userId, network, address) {
    try {
      var p = await fetchMyProfile();
      var list = Array.isArray(p.withdrawal_addresses) ? p.withdrawal_addresses.slice() : [];
      list = list.filter(function (e) { return !(e && e.network === network); });
      list.push({ label: network, asset: "USDT", network: network, address: address });
      await sb.from("profiles").update({ withdrawal_addresses: list }).eq("id", userId);
      return withdrawalAddressesObject(list);
    } catch (_) { return {}; }
  }
  actions.withdraw = async function (body) {
    var user = await requireUser();
    var ref = clientRef("PLYN-WDR-", body.clientReference);
    var row = unwrap(await sb.rpc("request_withdrawal", {
      p_amount: num(body.amount),
      p_asset: trim(body.asset) || "USDT",
      p_network: trim(body.network) || null,
      p_wallet_address: trim(body.wallet || body.destination),
      p_fund_password: str(body.fundPassword || ""),
      p_client_reference: ref
    }), "تعذّر إرسال طلب السحب.");
    var addresses = {};
    if (trim(body.network) && trim(body.wallet || body.destination)) {
      addresses = await saveWithdrawalAddress(user.id, trim(body.network), trim(body.wallet || body.destination));
    }
    var p = await fetchMyProfile().catch(function () { return null; });
    return {
      ok: true, status: row.status || "pending", withdrawalStatus: row.status || "pending",
      duplicate: false, clientReference: row.client_reference || ref,
      newBalance: p ? num(p.balance) : undefined, withdrawalAddresses: addresses
    };
  };

  actions.transferInternal = async function (body) {
    await requireUser();
    var ref = clientRef("PLYN-TRF-", body.clientReference);
    var row = unwrap(await sb.rpc("transfer_by_uid", {
      p_to_uid: trim(body.recipientUid),
      p_amount: num(body.amount),
      p_asset: trim(body.asset) || "USDT",
      p_fund_password: str(body.fundPassword || ""),
      p_client_reference: ref,
      p_note: trim(body.note) || null
    }), "تعذّر إتمام التحويل.");
    var p = await fetchMyProfile().catch(function () { return null; });
    return {
      ok: true, status: row.status || "completed", duplicate: false,
      clientReference: row.client_reference || ref, reference: row.client_reference || ref,
      recipient: "", recipientUid: row.to_uid || trim(body.recipientUid),
      amount: num(row.amount), asset: row.asset || "USDT", total: num(row.amount),
      createdAt: ts(row.created_at), newBalance: p ? num(p.balance) : undefined
    };
  };

  async function liveUsdtPrice(asset) {
    if (asset === "USDT") return 1;
    /* Prefer the prices already on screen (same source the UI quoted);
       app.html exposes its markets array as __vaultaxMarketsList. */
    try {
      var list = window.__vaultaxMarketsList;
      if (Array.isArray(list)) {
        var hit = list.filter(function (m) { return m && m.sym === asset; })[0];
        if (hit && num(hit.price) > 0) return num(hit.price);
      }
    } catch (_) {}
    var r = await fetch("https://data-api.binance.vision/api/v3/ticker/price?symbol=" +
      encodeURIComponent(asset + "USDT"));
    if (!r.ok) throw fail("NETWORK_ERROR", "تعذّر جلب السعر الحالي، حاول مرة أخرى.");
    var data = await r.json();
    var price = num(data && data.price);
    if (!(price > 0)) throw fail("NETWORK_ERROR", "تعذّر جلب السعر الحالي، حاول مرة أخرى.");
    return price;
  }
  actions.swapAssets = async function (body) {
    await requireUser();
    var from = trim(body.fromAsset).toUpperCase();
    var to = trim(body.toAsset).toUpperCase();
    var rate = num(body.rate);
    if (!(rate > 0)) {
      var prices = await Promise.all([liveUsdtPrice(from), liveUsdtPrice(to)]);
      rate = prices[0] / prices[1];
    }
    var ref = clientRef("PLYN-SWP-", body.clientReference);
    /* 0036: rate is fetched and executed server-side (swap-assets Edge
       Function); the client rate is only a stale-quote check there. */
    var inv = await sb.functions.invoke("swap-assets", {
      body: {
        fromAsset: from, toAsset: to,
        amount: num(body.amount), rate: rate,
        fundPassword: body.fundPassword || "",
        clientReference: ref
      }
    });
    if (inv.error) {
      var smsg = "";
      try {
        var sctx = inv.error.context;
        if (sctx && typeof sctx.json === "function") {
          var sj = await sctx.json();
          smsg = (sj && sj.error) || "";
        }
      } catch (_) {}
      throw fail("SWAP_FAILED", smsg || "تعذّر إتمام التبديل.");
    }
    var row = (inv.data && inv.data.swap) || {};
    return {
      ok: true, status: row.status || "completed", duplicate: false,
      clientReference: row.client_reference || ref, reference: row.client_reference || ref,
      fromAsset: row.from_asset, toAsset: row.to_asset,
      fromAmount: num(row.from_amount), toAmount: num(row.to_amount), rate: num(row.rate)
    };
  };

  function entryPriceFor(coin, pair) {
    try {
      var list = window.__vaultaxMarketsList;
      if (!Array.isArray(list)) return null;
      var sym = trim(coin).toUpperCase();
      if (!sym && pair) sym = trim(str(pair).split("/")[0]).toUpperCase();
      if (sym === "XAU" || sym === "GOLD") sym = "XAUUSD";
      var hit = list.filter(function (m) { return m && str(m.sym).toUpperCase() === sym; })[0];
      return hit && num(hit.price) > 0 ? num(hit.price) : null;
    } catch (_) { return null; }
  }
  actions.submitCode = async function (body) {
    await requireUser();
    var ref = clientRef("PLYN-TRD-", body.clientReference);
    var row = unwrap(await sb.rpc("submit_trade_code", {
      p_code: trim(body.code),
      p_client_reference: ref,
      p_coin: trim(body.coin) || null,
      p_coin_name: trim(body.coinName) || null,
      p_pair: trim(body.pair) || null,
      p_entry_price: entryPriceFor(body.coin, body.pair),
      p_category: trim(body.category) || null,
      p_category_label: trim(body.categoryLabel) || null
    }), "تعذّر إرسال الكود.");
    return {
      ok: true, status: row.status || "pending", codeStatus: row.status || "pending",
      duplicate: row.duplicate === true, message: row.message || "",
      pair: row.pair || trim(body.pair), coin: row.coin || trim(body.coin),
      coinName: row.coin_name || trim(body.coinName),
      rewardAmount: num(row.reward_amount), tier: row.tier || "",
      balanceSnapshot: num(row.balance_snapshot),
      minimumBalanceRequired: num(row.minimum_balance_required),
      profitRuleRate: num(row.profit_rate),
      direction: row.direction || "", entryPrice: num(row.entry_price),
      clientReference: row.client_reference || ref
    };
  };

  actions.listAutoInvestPlans = async function () {
    var user = await requireUser();
    var results = await Promise.all([
      sb.from("auto_invest_plans").select("*").eq("user_id", user.id)
        .order("created_at", { ascending: false }).limit(100),
      sb.from("auto_invest_payouts").select("*").eq("user_id", user.id)
        .order("created_at", { ascending: false }).limit(200),
      fetchMyProfile().catch(function () { return null; })
    ]);
    return {
      ok: true,
      plans: (unwrap(results[0]) || []).map(mapPlan),
      payouts: (unwrap(results[1]) || []).map(mapPayout),
      balance: results[2] ? num(results[2].balance) : 0
    };
  };

  /* ------------------------------------------- security / profile / misc */
  actions.setFundPassword = async function (body) {
    await requireUser();
    unwrap(await sb.rpc("set_fund_password", {
      p_new_password: str(body.fundPassword),
      p_current_password: trim(body.currentFundPassword) || null
    }), "تعذّر حفظ كلمة سر الأموال.");
    return { ok: true, fundPasswordEnabled: true };
  };
  actions.verifyFundPassword = async function (body) {
    await requireUser();
    var ok = unwrap(await sb.rpc("verify_fund_password", {
      p_password: str(body.fundPassword || body.password || "")
    }), "تعذّر التحقق من كلمة سر الأموال.");
    return { ok: true, valid: ok === true };
  };
  actions.changePassword = async function (body) {
    var user = await requireUser();
    var reauth = await sb.auth.signInWithPassword({
      email: trim(user.email).toLowerCase(), password: str(body.oldPassword)
    });
    if (reauth.error) throw fail("invalid_credentials", "كلمة المرور الحالية غير صحيحة.");
    sessionCache = null;
    var result = await sb.auth.updateUser({ password: str(body.newPassword) });
    if (result.error) throw mapError(result.error, "تعذّر تغيير كلمة المرور.");
    return { ok: true };
  };
  actions.requestEmailChange = async function (body) {
    await requireUser();
    var newEmail = trim(body.newEmail).toLowerCase();
    var result = await sb.auth.updateUser({ email: newEmail });
    if (result.error) throw mapError(result.error, "تعذّر إرسال رمز تأكيد البريد الجديد.");
    try { localStorage.setItem("vaultax_pending_email", newEmail); } catch (_) {}
    return { ok: true, accepted: true };
  };
  actions.confirmEmailChange = async function (body) {
    await requireUser();
    var newEmail = "";
    try { newEmail = localStorage.getItem("vaultax_pending_email") || ""; } catch (_) {}
    if (!newEmail) throw fail("no_pending", "اطلب تغيير البريد أولاً ثم أدخل الرمز.");
    var result = await sb.auth.verifyOtp({
      email: newEmail, token: trim(body.code), type: "email_change"
    });
    if (result.error) throw mapError(result.error, "رمز التأكيد غير صحيح أو منتهي الصلاحية.");
    sessionCache = null;
    try { localStorage.removeItem("vaultax_pending_email"); } catch (_) {}
    return { ok: true, email: newEmail };
  };
  actions.updateProfile = async function (body) {
    var user = await requireUser();
    var patch = {};
    if (trim(body.displayName)) patch.display_name = trim(body.displayName).slice(0, 80);
    var avatarSaved = false, avatarDeleted = false;
    if (body.avatarDelete) { patch.avatar_url = null; avatarDeleted = true; }
    else if (trim(body.avatarDataUrl)) {
      var dataUrl = trim(body.avatarDataUrl);
      if (dataUrl.indexOf("data:image/") !== 0 || dataUrl.length > 60000)
        throw fail("avatar_invalid", "الصورة غير صالحة أو كبيرة جداً.");
      patch.avatar_url = dataUrl; /* UI already downscales to <=32k chars */
      avatarSaved = true;
    }
    if (Object.keys(patch).length) {
      unwrap(await sb.from("profiles").update(patch).eq("id", user.id),
        "تعذّر حفظ الملف الشخصي.");
    }
    var p = await fetchMyProfile();
    return {
      ok: true, displayName: p.display_name || "", avatarUrl: p.avatar_url || "",
      avatarStoredUrl: p.avatar_url || "", avatarSaved: avatarSaved, avatarDeleted: avatarDeleted
    };
  };
  actions.listSessions = async function (body) {
    var user = await requireUser();
    var rows = unwrap(await sb.from("device_sessions").select("*")
      .eq("user_id", user.id).is("revoked_at", null)
      .order("last_seen_at", { ascending: false }).limit(50)) || [];
    var currentDeviceId = trim(body.deviceId);
    var sessions = rows.map(function (r) {
      return {
        deviceId: r.device_id || r.id, device: r.device_name || r.platform || "جهاز",
        platform: r.platform || "", lastActive: ts(r.last_seen_at),
        current: !!currentDeviceId && r.device_id === currentDeviceId
      };
    });
    if (!sessions.some(function (s) { return s.current; })) {
      /* device_sessions has no client INSERT grant yet, so the current
         device is shown from local info; other devices appear once the
         server starts recording them. */
      sessions.unshift({
        deviceId: currentDeviceId || "current",
        device: trim(body.deviceLabel) || "هذا الجهاز",
        platform: trim(body.platform) || "", lastActive: new Date().toISOString(),
        current: true
      });
    }
    return { ok: true, sessions: sessions };
  };
  actions.revokeSession = async function (body) {
    var user = await requireUser();
    var target = trim(body.targetDeviceId);
    if (!target) throw fail("invalid_request", "اختر الجلسة المراد إنهاؤها.");
    var result = await sb.from("device_sessions")
      .update({ revoked_at: new Date().toISOString() })
      .eq("user_id", user.id).eq("device_id", target).select("id");
    if (result.error) throw mapError(result.error, "تعذّر إنهاء الجلسة.");
    if (!result.data || !result.data.length)
      throw fail("NOT_AVAILABLE", "إنهاء جلسة جهاز آخر غير متاح حالياً، استخدم إنهاء كل الجلسات الأخرى.");
    return { ok: true, revoked: result.data.length };
  };
  actions.revokeOtherSessions = async function () {
    await requireUser();
    var result = await sb.auth.signOut({ scope: "others" });
    if (result.error) throw mapError(result.error, "تعذّر إنهاء الجلسات الأخرى.");
    sessionCache = null;
    return { ok: true, revoked: 1 };
  };
  actions.logout = async function () {
    try { await sb.auth.signOut(); } catch (_) {}
    sessionCache = null;
    stopRealtime();
    lastInboxSeenAt = null;
    clearIdentity();
    return { ok: true };
  };
  actions.sessionCheck = async function () {
    var cfg = await appConfigAction().catch(function () { return { ok: true }; });
    var user = await currentUser();
    if (!user) return Object.assign({}, cfg, { ok: true, authenticated: false, banned: false });
    var p = await fetchMyProfile().catch(function () { return null; });
    if (!p) return Object.assign({}, cfg, { ok: true, authenticated: true, banned: false });
    var banned = p.banned === true || (p.status && p.status !== "active");
    return Object.assign({}, cfg, {
      ok: true, authenticated: true, banned: banned, username: p.username || cfg.username
    });
  };
  actions.appConfig = appConfigAction;
  actions.goldLive = async function () {
    /* No backend gold proxy anymore; the UI falls back to public gold feeds. */
    throw fail("NETWORK_ERROR", "NETWORK_ERROR");
  };

  /* ------------------------------------------------- support / alerts / push */
  actions.listSupportTickets = async function () {
    var user = await requireUser();
    var tickets = unwrap(await sb.from("support_tickets").select("*")
      .eq("user_id", user.id).order("created_at", { ascending: false }).limit(50)) || [];
    if (!tickets.length) return { ok: true, tickets: [] };
    var ids = tickets.map(function (t) { return t.id; });
    var messages = unwrap(await sb.from("support_messages").select("*")
      .in("ticket_id", ids).order("created_at", { ascending: true }).limit(500)) || [];
    var byTicket = {};
    messages.forEach(function (m) {
      byTicket[m.ticket_id] = byTicket[m.ticket_id] || [];
      byTicket[m.ticket_id].push(m);
    });
    return {
      ok: true,
      tickets: tickets.map(function (t) {
        var msgs = byTicket[t.id] || [];
        var mine = msgs.filter(function (m) { return !m.is_admin; });
        var replies = msgs.filter(function (m) { return m.is_admin; });
        return {
          id: t.id, subject: t.subject || "", category: t.category || "",
          status: t.status || "open", createdAt: ts(t.created_at),
          message: mine.length ? mine[0].body : (t.subject || ""),
          reply: replies.length ? replies[replies.length - 1].body : "",
          messages: msgs.map(function (m) {
            return { id: m.id, body: m.body, isAdmin: m.is_admin === true, createdAt: ts(m.created_at) };
          })
        };
      })
    };
  };
  actions.createSupportTicket = async function (body) {
    var user = await requireUser();
    var message = trim(body.message);
    if (!message) throw fail("invalid_request", "اكتب رسالتك أولاً.");
    var subject = trim(body.subject) || message.slice(0, 80);
    var ticket = unwrap(await sb.from("support_tickets")
      .insert({ user_id: user.id, subject: subject, category: trim(body.category) || null })
      .select("*").single(), "تعذّر إرسال رسالة الدعم.");
    unwrap(await sb.from("support_messages")
      .insert({ ticket_id: ticket.id, sender_id: user.id, is_admin: false, body: message }),
      "تعذّر إرسال رسالة الدعم.");
    return { ok: true, ticketId: ticket.id, status: ticket.status || "open" };
  };
  actions.replySupportTicket = async function (body) {
    var user = await requireUser();
    var message = trim(body.message);
    if (!isUuid(body.ticketId) || !message) throw fail("invalid_request", "اكتب رسالتك أولاً.");
    unwrap(await sb.from("support_messages")
      .insert({ ticket_id: body.ticketId, sender_id: user.id, is_admin: false, body: message }),
      "تعذّر إرسال الرد.");
    return { ok: true, ticketId: body.ticketId };
  };

  actions.listPriceAlerts = async function () {
    var user = await requireUser();
    var rows = unwrap(await sb.from("price_alerts").select("*").eq("user_id", user.id)
      .order("created_at", { ascending: false }).limit(100)) || [];
    return {
      ok: true,
      alerts: rows.map(function (a) {
        return {
          id: a.id, symbol: a.symbol, asset: a.asset || "",
          condition: a.condition, target: num(a.target_price),
          targetPrice: num(a.target_price), isActive: a.is_active === true,
          triggeredAt: ts(a.triggered_at), createdAt: ts(a.created_at)
        };
      })
    };
  };
  actions.createPriceAlert = async function (body) {
    var user = await requireUser();
    var symbol = trim(body.symbol).toUpperCase();
    var condition = trim(body.condition).toLowerCase() === "below" ? "below" : "above";
    var target = num(body.target != null ? body.target : body.targetPrice);
    if (!symbol || !(target > 0)) throw fail("invalid_request", "أدخل سعراً صحيحاً للتنبيه.");
    var asset = symbol.replace(/USDT$/, "");
    var row = unwrap(await sb.from("price_alerts").insert({
      user_id: user.id, symbol: symbol,
      asset: ["USDT", "BTC", "ETH", "SOL", "BNB", "XRP"].indexOf(asset) >= 0 ? asset : null,
      condition: condition, target_price: target, is_active: true
    }).select("*").single(), "تعذّر إنشاء تنبيه السعر.");
    return { ok: true, id: row.id, alert: { id: row.id, symbol: row.symbol,
             condition: row.condition, target: num(row.target_price) } };
  };
  actions.deletePriceAlert = async function (body) {
    var user = await requireUser();
    if (!isUuid(body.id)) throw fail("invalid_request", "تعذّر حذف التنبيه.");
    unwrap(await sb.from("price_alerts").delete()
      .eq("id", body.id).eq("user_id", user.id), "تعذّر حذف التنبيه.");
    return { ok: true, deleted: true };
  };

  actions.registerPushToken = async function (body) {
    var user = await currentUser();
    if (!user) return { ok: true, registered: false, reason: "not_authenticated" };
    var token = trim(body.token);
    if (!token) return { ok: true, registered: false, reason: "empty_token" };
    var topics = body.topics;
    if (typeof topics === "string") topics = topics.split(/[,\s]+/).filter(Boolean);
    if (!Array.isArray(topics)) topics = [];
    var platform = trim(body.platform).toLowerCase();
    if (["android", "ios", "web"].indexOf(platform) < 0) platform = "android";
    /* Security-definer RPC: rebinds this device token to the currently
       signed-in account (email vs Google on the same phone). Direct
       own-row upsert cannot move a token owned by another account. */
    var result = await sb.rpc("register_push_token", {
      p_token: token,
      p_app: trim(body.app) === "admin" ? "admin" : "main",
      p_platform: platform,
      p_app_version: trim(body.appVersion) || null,
      p_device_id: trim(body.deviceId) || null,
      p_lang: trim(body.lang) || "ar",
      p_topics: topics.length ? topics : null
    });
    if (result.error) throw mapError(result.error);
    return { ok: true, registered: true };
  };
  actions.listInbox = async function () {
    var user = await requireUser();
    return { ok: true, items: await fetchInbox(user.id) };
  };

  /* ------------------------------------------------------------- KYC */
  function base64ToBlob(base64, mimeType) {
    var binary = atob(str(base64).replace(/\s/g, ""));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mimeType || "image/jpeg" });
  }
  function extForMime(mime) {
    if (mime === "image/png") return "png";
    if (mime === "image/webp") return "webp";
    if (mime === "application/pdf") return "pdf";
    return "jpg";
  }
  actions.submitVerification = async function (body) {
    var user = await requireUser();
    var files = Array.isArray(body.files) ? body.files : [];
    var front = files.filter(function (f) { return f && f.key === "front"; })[0];
    var back = files.filter(function (f) { return f && f.key === "back"; })[0];
    if (!front || !front.base64) throw fail("kyc_front_required", "ارفع صورة الوجه الأمامي للوثيقة.");
    async function upload(file, side) {
      var mime = trim(file.mimeType) || "image/jpeg";
      var path = user.id + "/" + side + "." + extForMime(mime);
      var blob = base64ToBlob(file.base64, mime);
      if (blob.size > 10 * 1024 * 1024) throw fail("kyc_too_large", "حجم الصورة كبير جداً.");
      var result = await sb.storage.from("kyc").upload(path, blob, {
        contentType: mime, upsert: true
      });
      if (result.error) throw mapError(result.error, "تعذّر رفع وثيقة الهوية.");
      return path;
    }
    var frontPath = await upload(front, "front");
    var backPath = back && back.base64 ? await upload(back, "back") : null;
    var noteParts = [];
    if (trim(body.docType)) noteParts.push("doc:" + trim(body.docType));
    if (trim(body.residence || body.nationality)) noteParts.push("country:" + trim(body.residence || body.nationality));
    var row = unwrap(await sb.rpc("submit_kyc", {
      p_front_image_path: frontPath,
      p_back_image_path: backPath,
      p_reference: trim(body.clientReference) || null,
      p_note: noteParts.join(" | ") || null
    }), "تعذّر إرسال طلب التوثيق.");
    return { ok: true, status: "pending", verificationStatus: "Pending",
             kycStatus: (row && row.kyc_status) || "pending" };
  };

  /* ------------------------------------------- pending-op reconciliation */
  actions.getOperationByReference = async function (body) {
    var user = await requireUser();
    var ref = trim(body.clientReference);
    var kind = trim(body.kind);
    var table = { transfer: "transfers", swap: "swaps", trade: "trade_codes",
                  plan: "auto_invest_plans", deposit: "deposits",
                  withdrawal: "withdrawals" }[kind];
    if (!table || !ref) return { ok: true, found: false };
    var query = sb.from(table).select("*").eq("client_reference", ref).limit(1);
    if (table === "transfers") query = query.eq("from_user_id", user.id);
    else query = query.eq("user_id", user.id);
    var rows = unwrap(await query) || [];
    if (!rows.length) return { ok: true, found: false };
    var row = rows[0];
    var mapped = table === "transfers" ? mapTransfer(row, user.id)
      : table === "swaps" ? mapSwap(row)
      : table === "trade_codes" ? mapTradeCode(row)
      : table === "auto_invest_plans" ? mapPlan(row)
      : table === "deposits" ? mapDeposit(row) : mapWithdrawal(row);
    return Object.assign({ ok: true, found: true, kind: kind,
      statusCode: row.status || "", codeStatus: row.status || "" }, mapped);
  };

  /* ------------------------------------- realtime inbox + fallback polling */
  var realtimeChannel = null;
  var realtimeSubscribed = false;
  var realtimeUserId = null;
  var lastInboxCheckAt = 0;
  var lastInboxSeenAt = null;

  function notifyUi(row) {
    try {
      var data = row && row.data && typeof row.data === "object" ? row.data : {};
      if (typeof window.handleServerNotification === "function") {
        window.handleServerNotification(row.title || "", row.body || "",
          row.kind || data.type || "general", data.screen || "");
      }
    } catch (_) {}
  }
  function startRealtime(userId) {
    if (!userId || (realtimeChannel && realtimeUserId === userId)) return;
    stopRealtime();
    realtimeUserId = userId;
    try {
      realtimeChannel = sb.channel("vaultax-inbox-" + userId)
        .on("postgres_changes",
          { event: "INSERT", schema: "public", table: "notifications_inbox",
            filter: "user_id=eq." + userId },
          function (payload) {
            if (payload && payload.new) {
              lastInboxSeenAt = payload.new.created_at || lastInboxSeenAt;
              notifyUi(payload.new);
            }
          })
        .subscribe(function (status) {
          realtimeSubscribed = status === "SUBSCRIBED";
        });
    } catch (_) {
      realtimeChannel = null;
      realtimeSubscribed = false;
    }
  }
  function stopRealtime() {
    if (realtimeChannel) {
      try { sb.removeChannel(realtimeChannel); } catch (_) {}
    }
    realtimeChannel = null;
    realtimeSubscribed = false;
    realtimeUserId = null;
  }
  /* Fallback when Realtime is unavailable (e.g. table not in the realtime
     publication yet): poll the inbox once a minute while signed in.
     The UI's own 60s badge refresh also covers this; this poll only
     surfaces brand-new rows through the same notification path. */
  setInterval(async function () {
    try {
      if (document.hidden || realtimeSubscribed) return;
      if (Date.now() - lastInboxCheckAt < 55000) return;
      lastInboxCheckAt = Date.now();
      var user = await currentUser();
      if (!user) return;
      if (!lastInboxSeenAt) {
        var latest = unwrap(await sb.from("notifications_inbox")
          .select("created_at").eq("user_id", user.id)
          .order("created_at", { ascending: false }).limit(1)) || [];
        lastInboxSeenAt = latest.length ? latest[0].created_at : new Date().toISOString();
        return;
      }
      var rows = unwrap(await sb.from("notifications_inbox")
        .select("id,title,body,kind,data,created_at").eq("user_id", user.id)
        .gt("created_at", lastInboxSeenAt)
        .order("created_at", { ascending: true }).limit(20)) || [];
      rows.forEach(function (row) {
        lastInboxSeenAt = row.created_at;
        notifyUi(row);
      });
    } catch (_) {}
  }, 60000);

  async function markNotificationsRead(ids) {
    try {
      var user = await currentUser();
      if (!user || !Array.isArray(ids)) return;
      var uuids = ids.filter(isUuid);
      if (!uuids.length) return;
      await sb.from("notifications_inbox")
        .update({ is_read: true, read_at: new Date().toISOString() })
        .eq("user_id", user.id).in("id", uuids);
    } catch (_) {}
  }

  /* ------------------------------------------------------------ dispatch */
  async function dispatch(action, body) {
    var fn = actions[action];
    if (!fn) throw fail("unknown_action", "هذه الخدمة غير متاحة حالياً.");
    var result = await fn(body || {});
    if (!result || result.ok !== true) {
      throw fail("INVALID_RESPONSE", "تعذّر إتمام الطلب، حاول مرة أخرى.");
    }
    return result;
  }

  /* ---------------------------------------------- session sync with the UI */
  var syncing = false;
  async function syncSession() {
    if (syncing) return false;
    syncing = true;
    try {
      var user = await currentUser();
      if (!user) return false;
      /* OTP verification creates a session mid-flow (signup / password
         reset). Do not auto-enter the app until that flow completes:
         the welcome form drives entry itself. */
      try {
        var pendingReset = sessionStorage.getItem("vaultax_pending_reset");
        var pendingSignup = pendingSignupRead();
        var email = trim(user.email).toLowerCase();
        if ((pendingReset && pendingReset === email) ||
            (pendingSignup && trim(pendingSignup.email).toLowerCase() === email)) {
          return false;
        }
      } catch (_) {}
      var p = await claimPendingReferral(await fetchMyProfile());
      if (p.banned === true || (p.status && p.status !== "active")) {
        try { await sb.auth.signOut(); } catch (_) {}
        sessionCache = null;
        clearIdentity();
        if (typeof window.__vaultaxHandleBanned === "function") window.__vaultaxHandleBanned();
        return false;
      }
      saveIdentityFromProfile(p);
      startRealtime(p.id);
      /* Enter the app if the welcome screen is still up (OAuth return,
         email-link return, or a restored session). */
      try {
        var welcome = document.getElementById("welcomeScreen");
        if (welcome && !welcome.hidden && typeof window.__plynEnterApp === "function") {
          window.__plynEnterApp(false);
        }
        if (typeof window.refreshAccountSnapshot === "function") {
          window.refreshAccountSnapshot({ force: true }).catch(function () {});
        }
        if (typeof window.__plynRebindPushIdentity === "function") {
          window.__plynRebindPushIdentity(true);
        }
      } catch (_) {}
      return true;
    } catch (_) {
      return false;
    } finally {
      syncing = false;
    }
  }
  function syncSessionSoon() {
    /* Adapter loads before the UI script; retry until its hooks exist. */
    var attempts = 0;
    var tick = function () {
      attempts++;
      syncSession().then(function (ok) {
        if (!ok && attempts < 10) setTimeout(tick, 700);
      });
    };
    setTimeout(tick, 300);
  }

  function pushNativeSession(session) {
    try {
      if (window.AndroidBridge && AndroidBridge.setSupabaseSession) {
        AndroidBridge.setSupabaseSession(
          session && session.access_token ? session.access_token : "");
      }
    } catch (_) {}
  }
  function reregisterStoredPushToken() {
    try {
      var saved = JSON.parse(localStorage.getItem("vaultax_push_token") || "null");
      if (saved && saved.token) {
        dispatch("registerPushToken", saved).catch(function () {});
      }
    } catch (_) {}
  }
  sb.auth.onAuthStateChange(function (event, session) {
    sessionCache = { user: session ? session.user : null, at: Date.now() };
    if (event === "SIGNED_IN" || event === "INITIAL_SESSION" ||
        event === "TOKEN_REFRESHED" || event === "USER_UPDATED") {
      pushNativeSession(session);
      if (session && session.user) {
        startRealtime(session.user.id);
        reregisterStoredPushToken();
        if (event !== "TOKEN_REFRESHED") syncSessionSoon();
      }
    } else if (event === "SIGNED_OUT") {
      pushNativeSession(null);
      stopRealtime();
      lastInboxSeenAt = null;
    }
  });

  /* OAuth / email-link error return: show it on the welcome screen. */
  (function surfaceAuthError() {
    try {
      var params = new URLSearchParams(location.search);
      var hash = new URLSearchParams(str(location.hash).replace(/^#/, ""));
      var description = params.get("error_description") || hash.get("error_description");
      var error = params.get("error") || hash.get("error");
      if (!error && !description) return;
      var clean = new URL(location.href);
      clean.hash = "";
      clean.searchParams.delete("error");
      clean.searchParams.delete("error_description");
      clean.searchParams.delete("error_code");
      history.replaceState(null, "", clean.pathname + clean.search);
      var attempts = 0;
      var show = function () {
        attempts++;
        var node = document.getElementById("welcomeActionStatus");
        if (node) {
          node.textContent = "تعذّر تسجيل الدخول عبر Google، حاول مجدداً أو استخدم البريد الإلكتروني.";
          node.hidden = false;
          node.classList.add("visible");
          return;
        }
        if (attempts < 10) setTimeout(show, 500);
      };
      setTimeout(show, 400);
    } catch (_) {}
  })();

  /* Push-token hook for the Android bridge. The main UI script also defines
     window.__plynPushToken (same flow via PLYN_BACKEND.registerPushToken);
     this early definition covers tokens delivered before it loads, and
     __vaultaxRegisterPushToken stays available as a stable alias. */
  window.__vaultaxRegisterPushToken = function (token, topics) {
    var payload = {
      token: token, topics: topics || "",
      deviceId: (function () {
        try { return localStorage.getItem("plyn_device_id") || ""; } catch (_) { return ""; }
      })(),
      platform: "android",
      lang: (function () {
        try { return (document.documentElement.lang || "ar").slice(0, 2); } catch (_) { return "ar"; }
      })()
    };
    try { localStorage.setItem("vaultax_push_token", JSON.stringify(payload)); } catch (_) {}
    return dispatch("registerPushToken", payload)
      .catch(function () { return { ok: true, registered: false }; });
  };
  if (typeof window.__plynPushToken !== "function") {
    window.__plynPushToken = window.__vaultaxRegisterPushToken;
  }

  window.VaultaXSupabase = {
    client: sb,
    config: { url: SUPABASE_URL, googleOAuthEnabled: GOOGLE_OAUTH_ENABLED, googleClientId: GOOGLE_CLIENT_ID },
    dispatch: dispatch,
    googleOAuth: googleOAuth,
    markNotificationsRead: markNotificationsRead,
    syncSession: syncSession,
    startRealtime: startRealtime,
    stopRealtime: stopRealtime
  };

  syncSessionSoon();
})();
