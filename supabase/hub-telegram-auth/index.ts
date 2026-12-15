import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
const WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET")!;
const CODE_PEPPER = Deno.env.get("TELEGRAM_CODE_PEPPER")!;

const BOT_USERNAME = "Profiuzbekistan_bot";
const CODE_LIFETIME = 5 * 60 * 1000;

const db = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function validChallenge(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
}

async function challengeHash(challenge: string) {
  return sha256("challenge:" + CODE_PEPPER + ":" + challenge);
}

async function codeHash(challenge: string, code: string) {
  return sha256("code:" + CODE_PEPPER + ":" + challenge + ":" + code);
}

function generateCode() {
  const bytes = new Uint32Array(1);
  const limit = Math.floor(4294967296 / 1000000) * 1000000;
  let number: number;
  do {
    crypto.getRandomValues(bytes);
    number = bytes[0];
  } while (number >= limit);
  return String(number % 1000000).padStart(6, "0");
}

async function sendTelegram(chatId: number, message: string) {
  const response = await fetch(
    "https://api.telegram.org/bot" + BOT_TOKEN + "/sendMessage",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
      }),
    },
  );

  if (!response.ok) {
    throw new Error("Telegram message delivery failed");
  }
}

// TG Studio Hub: only verified private Telegram updates, no names, OTPs or message content.
async function recordHubBotUpdate(update: any): Promise<void> {
  try {
    const m = update?.message;
    if (m?.chat?.type !== "private" || m?.from?.is_bot === true ||
        !Number.isSafeInteger(m?.from?.id) || m.from.id <= 0 ||
        !Number.isSafeInteger(update?.update_id) || update.update_id < 0) return;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode("profi-hub-bot-v1:" + CODE_PEPPER),
      {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
    const digest = await crypto.subtle.sign("HMAC", key, enc.encode(String(m.from.id)));
    const userKey = Array.from(new Uint8Array(digest)).map(v=>v.toString(16).padStart(2,"0")).join("");
    const isStart = typeof m.text === "string" && /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(m.text.trim());
    const { error } = await db.rpc("tg_hub_record_profi_bot", {
      p_update_id: update.update_id, p_user_key: userKey, p_is_start: isStart,
    }).abortSignal(AbortSignal.timeout(2500));
    if (error) console.warn("Hub bot metrics failed", error.code);
  } catch { console.warn("Hub bot metrics unavailable"); }
}

async function handleTelegram(update: any) {
  const message = update?.message;
  if (!message || message.chat?.type !== "private") {
    return;
  }

  const telegramId = Number(message.from?.id);
  const chatId = Number(message.chat?.id);

  if (!Number.isSafeInteger(telegramId) ||
      !Number.isSafeInteger(chatId) ||
      telegramId <= 0 || chatId <= 0) {
    return;
  }

  const text = String(message.text || "").trim();
  const match = text.match(/^\/start(?:@\w+)?(?:\s+([a-f0-9-]+))?$/i);

  if (!match || !match[1] || !validChallenge(match[1])) {
    await sendTelegram(
      chatId,
      "Profi.UZ\n\nДля входа откройте сайт или приложение Profiuz.uz, нажмите «Войти через Telegram» и перейдите в бота по предложенной ссылке.",
    );
    return;
  }

  const challenge = match[1].toLowerCase();
  const hashedChallenge = await challengeHash(challenge);

  const { data: existing, error: existingError } = await db
    .from("telegram_auth_codes")
    .select("id")
    .eq("challenge_hash", hashedChallenge)
    .limit(1);

  if (existingError) throw existingError;

  if (existing?.length) {
    await sendTelegram(
      chatId,
      "Этот запрос входа уже использован. Начните вход заново в Profi.UZ.",
    );
    return;
  }

  const minuteAgo = new Date(Date.now() - 60000).toISOString();

  const { data: recent, error: recentError } = await db
    .from("telegram_auth_codes")
    .select("id")
    .eq("telegram_id", telegramId)
    .gte("created_at", minuteAgo)
    .limit(1);

  if (recentError) throw recentError;

  if (recent?.length) {
    await sendTelegram(
      chatId,
      "Подождите одну минуту перед повторным запросом кода.",
    );
    return;
  }

  const code = generateCode();

  const { error } = await db
    .from("telegram_auth_codes")
    .insert({
      telegram_id: telegramId,
      challenge_hash: hashedChallenge,
      code_hash: await codeHash(challenge, code),
      expires_at: new Date(Date.now() + CODE_LIFETIME).toISOString(),
      attempts: 0,
    });

  if (error) {
    if (error.code === "23505") return;
    throw error;
  }

  await sendTelegram(
    chatId,
    "🔐 Profi.UZ\n\nВаш код для входа:\n\n" + code + "\n\nКод действует 5 минут.\n\nНикому не сообщайте этот код. Если вы не запрашивали вход, проигнорируйте сообщение.",
  );
}

async function verifyCode(challenge: string, code: string) {
  const hashedChallenge = await challengeHash(challenge);

  const { data: records, error: lookupError } = await db
    .from("telegram_auth_codes")
    .select("id, telegram_id, expires_at, attempts, consumed_at")
    .eq("challenge_hash", hashedChallenge)
    .limit(1);

  if (lookupError) throw lookupError;

  const record = records?.[0];

  if (!record ||
      record.consumed_at ||
      record.attempts >= 5 ||
      new Date(record.expires_at).getTime() <= Date.now()) {
    return respond({ error: "Код недействителен или истёк." }, 400);
  }

  const { data: accepted, error: consumeError } = await db.rpc(
    "consume_telegram_auth_code",
    {
      p_id: record.id,
      p_telegram_id: record.telegram_id,
      p_challenge_hash: hashedChallenge,
      p_code_hash: await codeHash(challenge, code),
    },
  );

  if (consumeError) throw consumeError;

  if (!accepted) {
    return respond({ error: "Неверный код или превышен лимит попыток." }, 400);
  }

  const telegramId = record.telegram_id;

  const { data: linked, error: linkedError } = await db
    .from("telegram_auth_accounts")
    .select("user_id")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (linkedError) throw linkedError;

  let userId = linked?.user_id;
  const email = "telegram-" + telegramId + "@auth.profiuz.invalid";

  if (!userId) {
    const { data: created, error: createError } =
      await db.auth.admin.createUser({
        email,
        email_confirm: true,
        user_metadata: {
          telegram_id: telegramId,
          auth_source: "telegram",
        },
      });

    if (createError || !created.user) {
      throw createError || new Error("Account creation failed");
    }

    userId = created.user.id;

    const { error: linkError } = await db
      .from("telegram_auth_accounts")
      .insert({
        telegram_id: telegramId,
        user_id: userId,
      });

    if (linkError) throw linkError;
  }

  const { data: account, error: accountError } =
    await db.auth.admin.getUserById(userId);

  if (accountError || !account.user?.email) {
    throw accountError || new Error("Account not found");
  }

  const { data: link, error: linkError } =
    await db.auth.admin.generateLink({
      type: "magiclink",
      email: account.user.email,
    });

  if (linkError || !link.properties?.hashed_token) {
    throw linkError || new Error("Session link creation failed");
  }

  const { data: auth, error: authError } =
    await db.auth.verifyOtp({
      token_hash: link.properties.hashed_token,
      type: "magiclink",
    });

  if (authError || !auth.session) {
    throw authError || new Error("Session creation failed");
  }

  return respond({
    success: true,
    access_token: auth.session.access_token,
    refresh_token: auth.session.refresh_token,
    expires_in: auth.session.expires_in,
    token_type: "bearer",
  });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: cors });
  }

  if (request.method !== "POST") {
    return respond({ error: "Method not allowed" }, 405);
  }

  try {
    if (!BOT_TOKEN || !WEBHOOK_SECRET || !CODE_PEPPER) {
      throw new Error("Missing Telegram secrets");
    }

    const url = new URL(request.url);

    if (url.searchParams.get("mode") === "webhook") {
      const supplied = request.headers.get(
        "X-Telegram-Bot-Api-Secret-Token",
      );

      if (!supplied || supplied !== WEBHOOK_SECRET) {
        return respond({ error: "Unauthorized" }, 401);
      }

      const update = await request.json();
      const metricsTask = recordHubBotUpdate(update);
      const runtime = (globalThis as typeof globalThis & {EdgeRuntime?:{waitUntil:(task:Promise<void>)=>void}}).EdgeRuntime;
      if (typeof runtime?.waitUntil === "function") runtime.waitUntil(metricsTask);
      else await metricsTask;
      await handleTelegram(update);
      return respond({ ok: true });
    }

    const body = await request.json();

    if (body.action === "start") {
      const challenge = crypto.randomUUID();

      return respond({
        challenge,
        bot_url: "https://t.me/" + BOT_USERNAME + "?start=" + challenge,
        expires_in: 300,
      });
    }

    if (body.action === "verify") {
      if (!validChallenge(body.challenge) ||
          typeof body.code !== "string" ||
          !/^\d{6}$/.test(body.code)) {
        return respond({ error: "Неверный формат данных." }, 400);
      }

      return await verifyCode(
        body.challenge.toLowerCase(),
        body.code,
      );
    }

    return respond({ error: "Unknown action" }, 400);
  } catch (error) {
    console.error("Telegram auth:", error);
    return respond(
      { error: "Ошибка авторизации. Попробуйте позже." },
      500,
    );
  }
});