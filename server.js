const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const sharp = require("sharp");
const { normalizeCianFeed } = require("./cian-layout");
const { createCianSafeImage } = require("./cian-frame");
const { del, list, put } = require("@vercel/blob");
const { PLAN, createSaasStore, isSubscriptionActive, normalizeEmail } = require("./saas-store");
const { createFreeKassa } = require("./freekassa");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const FEEDS_DIR = path.join(DATA_DIR, "feeds");
const LAYOUTS_DIR = path.join(DATA_DIR, "layouts");
const PROJECT_STATES_DIR = path.join(DATA_DIR, "projects");
const INDEX_FILE = path.join(DATA_DIR, "feeds-index.json");
const LAYOUTS_INDEX_FILE = path.join(DATA_DIR, "layouts-index.json");
const PROJECTS_INDEX_FILE = path.join(DATA_DIR, "projects-index.json");
const BRAND_PROFILES_FILE = path.join(DATA_DIR, "brand-profiles.json");
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_LAYOUT_BYTES = 12 * 1024 * 1024;
const AUTH_USERNAME = String(process.env.AUTH_USERNAME || "sozdateli");
const AUTH_PASSWORD = String(process.env.AUTH_PASSWORD || "");
const AUTH_SECRET = String(process.env.AUTH_SECRET || AUTH_PASSWORD);
const AUTH_COOKIE = "feeddev_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const APP_MODE = String(process.env.APP_MODE || "internal").toLowerCase() === "external" ? "external" : "internal";
const SAAS_SESSION_SECRET = String(process.env.SAAS_SESSION_SECRET || "");
const SESSION_SECRET = APP_MODE === "external" ? SAAS_SESSION_SECRET : AUTH_SECRET;
const EXTERNAL_ADMIN_EMAIL = normalizeEmail(process.env.EXTERNAL_ADMIN_EMAIL);
const EXTERNAL_ADMIN_PASSWORD = String(process.env.EXTERNAL_ADMIN_PASSWORD || "");
const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "");
const TELEGRAM_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "");
const SMTP_HOST = String(process.env.SMTP_HOST || "");
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_SECURE = String(process.env.SMTP_SECURE || "false").toLowerCase() === "true";
const SMTP_USER = String(process.env.SMTP_USER || "");
const SMTP_PASS = String(process.env.SMTP_PASS || "");
const EMAIL_FROM = String(process.env.EMAIL_FROM || SMTP_USER || "");
const MONITOR_INTERVAL_MINUTES = 12 * 60;
const telegramLinks = require('./telegram-link').createTelegramLinks({file:path.join(DATA_DIR,'telegram-links.json')});
const saasStore = APP_MODE === "external" && process.env.SAAS_DATA_SECRET
  ? createSaasStore({ dataDir: DATA_DIR, secret: process.env.SAAS_DATA_SECRET })
  : null;
const freeKassa = createFreeKassa({
  merchantId: process.env.FREEKASSA_MERCHANT_ID,
  secret1: process.env.FREEKASSA_SECRET_1,
  secret2: process.env.FREEKASSA_SECRET_2,
  paymentUrl: process.env.FREEKASSA_PAYMENT_URL
});
async function telegramApi(method, body={}) {
  if(!TELEGRAM_BOT_TOKEN)throw Error('Бот ещё не настроен. Обратитесь к администратору.');
  const response=await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
  const result=await response.json();
  if(!response.ok || !result.ok)throw Error('Telegram недоступен. Проверьте настройки бота.');
  return result.result;
}
let pollingTelegram=false;
async function pollTelegram(){
  if(!TELEGRAM_BOT_TOKEN || pollingTelegram)return;
  pollingTelegram=true;
  try { for(const update of await telegramApi('getUpdates',{offset:telegramLinks.offset(),timeout:20,allowed_updates:['message']}))telegramLinks.accept(update); }
  catch { console.error('Telegram: не удалось получить сообщения бота'); }
  finally {pollingTelegram=false;}
}
const feedMonitor = require('./feed-monitor');
const monitor = feedMonitor.createMonitor({file:path.join(DATA_DIR,'monitor.json'),notify:sendMonitorAlerts,intervalMs:MONITOR_INTERVAL_MINUTES*60*1000});
const { syncInterval, isSyncDue } = require('./source-schedule');
let syncingPublishedFeeds = false;

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".pdf": "application/pdf"
};

function ensureStorage() {
  fs.mkdirSync(FEEDS_DIR, { recursive: true });
  fs.mkdirSync(LAYOUTS_DIR, { recursive: true });
  fs.mkdirSync(PROJECT_STATES_DIR, { recursive: true });
  if (!fs.existsSync(INDEX_FILE)) fs.writeFileSync(INDEX_FILE, "[]\n");
  if (!fs.existsSync(LAYOUTS_INDEX_FILE)) fs.writeFileSync(LAYOUTS_INDEX_FILE, "[]\n");
  if (!fs.existsSync(PROJECTS_INDEX_FILE)) fs.writeFileSync(PROJECTS_INDEX_FILE, "[]\n");
}

function usesBlobStorage() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN);
}

function canUseLocalStorage() {
  return !process.env.VERCEL;
}

function requireWritableStorage() {
  if (usesBlobStorage() || canUseLocalStorage()) return;
  throw new Error("Vercel Blob не подключен. Добавьте BLOB_READ_WRITE_TOKEN в Environment Variables для Production и сделайте Redeploy.");
}

function telegramAlertsEnabled(chatId = TELEGRAM_CHAT_ID) {
  return Boolean(TELEGRAM_BOT_TOKEN && chatId);
}

function emailAlertsEnabled() {
  return Boolean(SMTP_HOST && SMTP_PORT && SMTP_USER && SMTP_PASS && EMAIL_FROM);
}

function readLocalIndex() {
  ensureStorage();
  try {
    const parsed = JSON.parse(fs.readFileSync(INDEX_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalIndex(feeds) {
  ensureStorage();
  fs.writeFileSync(INDEX_FILE, `${JSON.stringify(feeds, null, 2)}\n`);
}

function readLocalLayoutsIndex() {
  ensureStorage();
  try {
    const parsed = JSON.parse(fs.readFileSync(LAYOUTS_INDEX_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalLayoutsIndex(layouts) {
  ensureStorage();
  fs.writeFileSync(LAYOUTS_INDEX_FILE, `${JSON.stringify(layouts, null, 2)}\n`);
}

function readLocalProjects() {
  ensureStorage();
  try {
    const parsed = JSON.parse(fs.readFileSync(PROJECTS_INDEX_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalProjects(projects) {
  ensureStorage();
  fs.writeFileSync(PROJECTS_INDEX_FILE, `${JSON.stringify(projects, null, 2)}\n`);
}

function isSafeProjectId(value) {
  return /^[a-zA-Z0-9_-]{1,100}$/.test(String(value || ""));
}

function localProjectStatePath(projectId) {
  if (!isSafeProjectId(projectId)) return "";
  return path.join(PROJECT_STATES_DIR, `${projectId}.json`);
}

function readLocalProjectState(projectId) {
  const filePath = localProjectStatePath(projectId);
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeLocalProjectState(projectId, state) {
  const filePath = localProjectStatePath(projectId);
  if (!filePath) throw new Error("Некорректный идентификатор проекта.");
  const serialized = JSON.stringify(state && typeof state === "object" ? state : {});
  if (Buffer.byteLength(serialized, "utf8") > 18 * 1024 * 1024) {
    throw new Error("Состояние проекта слишком большое. Удалите старые черновики или изображения и повторите попытку.");
  }
  ensureStorage();
  fs.writeFileSync(filePath, `${serialized}\n`);
}

function readBrandProfiles() {
  ensureStorage();
  if (!fs.existsSync(BRAND_PROFILES_FILE)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(BRAND_PROFILES_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeBrandProfiles(profiles) {
  ensureStorage();
  fs.writeFileSync(BRAND_PROFILES_FILE, `${JSON.stringify(profiles, null, 2)}\n`);
}

async function readFeeds() {
  if (!usesBlobStorage() && !canUseLocalStorage()) return [];
  if (!usesBlobStorage()) return readLocalIndex();

  const result = await list({ prefix: "feed-records/", limit: 1000 });
  const records = await Promise.all(result.blobs.map(async blob => {
    const response = await fetch(blob.url, { cache: "no-store" });
    return response.ok ? response.json() : null;
  }));

  return records
    .filter(Boolean)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

async function readLayouts() {
  if (!usesBlobStorage() && !canUseLocalStorage()) return [];
  if (!usesBlobStorage()) return readLocalLayoutsIndex();

  const result = await list({ prefix: "layout-records/", limit: 1000 });
  const records = await Promise.all(result.blobs.map(async blob => {
    const response = await fetch(blob.url, { cache: "no-store" });
    return response.ok ? response.json() : null;
  }));

  return records
    .filter(Boolean)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

async function persistFeedXml(slug, xml) {
  requireWritableStorage();
  xml = normalizeCianFeed(xml);
  if (!usesBlobStorage()) {
    ensureStorage();
    fs.writeFileSync(path.join(FEEDS_DIR, `${slug}.xml`), xml);
    return null;
  }

  return put(`feeds/${slug}.xml`, xml, {
    access: "public",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/xml; charset=utf-8",
    cacheControlMaxAge: 60
  });
}

async function persistFeedRecord(record) {
  requireWritableStorage();
  if (!usesBlobStorage()) {
    const feeds = readLocalIndex().filter(feed => feed.slug !== record.slug);
    feeds.unshift(record);
    writeLocalIndex(feeds);
    return;
  }

  await put(`feed-records/${record.slug}.json`, JSON.stringify(record), {
    access: "public",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json; charset=utf-8",
    cacheControlMaxAge: 60
  });
}

function normalizedUrl(value = "") {
  try {
    const url = new URL(String(value).trim());
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return String(value || "").trim().replace(/\/$/, "");
  }
}

async function readPublishedFeedXml(record) {
  if (!usesBlobStorage()) {
    const file = path.join(FEEDS_DIR, `${record.slug}.xml`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }
  const response = await fetch(record.blobUrl || record.url, { cache: "no-store" });
  if (!response.ok) throw new Error(`Текущий XML фида недоступен: HTTP ${response.status}`);
  return response.text();
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function brandProfileAssetBuffer(profile) {
  const match = String(profile?.assetDataUrl || "").match(/^data:image\/(?:png|jpe?g|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/i);
  return match ? Buffer.from(match[1], "base64") : null;
}

async function downloadBrandImage(imageUrl) {
  const image = new URL(imageUrl);
  return feedMonitor.download(image.href, 0, { binary: true, maxBytes: MAX_LAYOUT_BYTES });
}

async function createServerBrandedLayout({ sourceUrl, profile, record, externalId, item = {} }) {
  const badgeBuffer = brandProfileAssetBuffer(profile);
  if (!badgeBuffer) throw new Error("На сервере не сохранена подложка брендинга.");
  const sourceBuffer = await downloadBrandImage(sourceUrl);
  const badge = sharp(badgeBuffer);
  const badgeMetadata = await badge.metadata();
  const width = Number(badgeMetadata.width || 0);
  const height = Number(badgeMetadata.height || 0);
  if (!width || !height) throw new Error("Не удалось определить размер подложки.");

  const safeXPercent = clampNumber(profile.safeXPercent, 0, 95, 56);
  const safeYPercent = clampNumber(profile.safeYPercent, 0, 95, 10);
  const safeWidthPercent = clampNumber(profile.safeWidthPercent, 5, 100 - safeXPercent, 40);
  const safeHeightPercent = clampNumber(profile.safeHeightPercent, 5, 100 - safeYPercent, 80);
  const widthPercent = clampNumber(profile.widthPercent, 20, 95, 40);
  const safe = {
    x: Math.round(width * safeXPercent / 100),
    y: Math.round(height * safeYPercent / 100),
    width: Math.round(width * safeWidthPercent / 100),
    height: Math.round(height * safeHeightPercent / 100)
  };
  const scale = Math.min(1, widthPercent / Math.max(1, safeWidthPercent));
  const frameWidth = Math.max(1, Math.round(safe.width * scale));
  const frameHeight = Math.max(1, Math.round(safe.height * scale));
  const resized = await sharp(sourceBuffer)
    .resize({ width: frameWidth, height: frameHeight, fit: "inside" })
    .toBuffer({ resolveWithObject: true });
  const horizontalOffset = clampNumber(profile.offsetXPercent, -60, 60, 0) * width / 100;
  const verticalOffset = clampNumber(profile.offsetYPercent, -60, 60, 0) * height / 100;
  const left = Math.max(safe.x, Math.min(safe.x + safe.width - resized.info.width, Math.round(safe.x + (safe.width - resized.info.width) / 2 + horizontalOffset)));
  const top = Math.max(safe.y, Math.min(safe.y + safe.height - resized.info.height, Math.round(safe.y + (safe.height - resized.info.height) / 2 + verticalOffset)));
  const overlays = [{ input: resized.data, left, top }];
  if (profile.headline || profile.subline) {
    const renderText = value => String(value || '').replace(/{{\s*(price|area|rooms|complex)\s*}}/gi, (_, field) => ({ price: `${Number(item.price || 0).toLocaleString('ru-RU')} ₽`, area: item.totalArea || '—', rooms: item.rooms || '—', complex: item.complexName || '' })[field.toLowerCase()] || '');
    const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const x = width * clampNumber(profile.textXPercent, 0, 100, 7) / 100;
    const y = height * clampNumber(profile.textYPercent, 0, 100, 10) / 100;
    const size = clampNumber(profile.textSize, 1, 500, 42);
    const color = /^#[0-9a-f]{6}$/i.test(profile.textColor || '') ? profile.textColor : '#111111';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><text x="${x}" y="${y + size}" font-family="Arial,sans-serif" font-size="${size}" font-weight="700" fill="${color}">${escape(renderText(profile.headline))}</text><text x="${x}" y="${y + size * 1.3 + Math.max(14, Math.round(size * .55))}" font-family="Arial,sans-serif" font-size="${Math.max(14, Math.round(size * .55))}" font-weight="500" fill="${color}">${escape(renderText(profile.subline))}</text></svg>`;
    overlays.push({ input: Buffer.from(svg), left: 0, top: 0 });
  }
  let output = await badge
    .flatten({ background: "#ffffff" })
    .composite(overlays)
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
  if (record.platform === 'cian') output = await createCianSafeImage(output);

  const safeSlug = `${makeSlug(record.slug).slice(0, 35)}-${makeSlug(externalId).slice(0, 30)}`;
  const fileName = `branded-auto-${safeSlug}${record.platform === 'cian' ? '-cian-safe-v1' : ''}.jpg`;
  const blob = await persistLayoutFile(fileName, output, "image/jpeg");
  const base = PUBLIC_BASE_URL || new URL(record.url).origin;
  const url = blob?.url || `${base}/layouts/${encodeURIComponent(fileName)}`;
  await persistLayoutRecord({
    id: `auto-${safeSlug}`,
    name: `Автопланировка ${externalId}`,
    fileName,
    contentType: "image/jpeg",
    size: output.length,
    project: record.slug,
    sourceUrl,
    blobUrl: blob?.url || "",
    url,
    updatedAt: new Date().toISOString()
  });
  return url;
}

async function syncPublishedFeeds() {
  if (syncingPublishedFeeds) return;
  syncingPublishedFeeds = true;
  try {
    const records = await readFeeds();
    for (const record of records) {
      const sourceUrl = String(record.sourceUrl || "").trim();
      if (!sourceUrl || record.sourceType === 'file' || normalizedUrl(sourceUrl) === normalizedUrl(record.url)) continue;
      try { if (!isSyncDue(record)) continue; }
      catch (error) { console.error(`Source sync configuration: ${record.slug}: ${error.message}`); continue; }

      const attemptedAt = new Date().toISOString();
      try {
        const sourceXml = await feedMonitor.download(sourceUrl);
        const currentXml = await readPublishedFeedXml(record);
        const brandProfiles = readBrandProfiles();
        const storedBrandProfile = brandProfiles[record.slug];
        const brandingProfile = storedBrandProfile?.profile
          ? { ...storedBrandProfile.profile, assetDataUrl: storedBrandProfile.assetDataUrl }
          : null;
        let manualOverrides = record.manualOverrides || {};
        const shouldMigrateManualOverrides = !record.manualOverridesMigrated;
        if (shouldMigrateManualOverrides && currentXml) {
          manualOverrides = {
            ...feedMonitor.inferManualOverrides(sourceXml, currentXml),
            ...manualOverrides
          };
        }
        if (!currentXml) throw Error('Опубликованная версия фида недоступна');
        const hasBranding = /(?:branded-|planirovka-na-podlozhke-|\/layouts\/auto-)/i.test(currentXml);
        const hasProfile = Boolean(brandProfileAssetBuffer(brandingProfile));
        const requiresBranding = hasBranding || hasProfile;
        const merged = await require('./feed-platform-sync').synchronize({
          sourceXml, currentXml, platform: record.platform, manualOverrides, sectionIdRules: record.sectionIdRules || [],
          brandNew: requiresBranding ? async item => {
            if (!hasProfile) throw Error('Для новых объектов нужна сохранённая подложка');
            if (!item.layoutPhoto) throw Error(`Не найдена планировка объекта ${item.externalId}`);
            return createServerBrandedLayout({ sourceUrl: item.layoutPhoto, profile: brandingProfile, record, externalId: item.externalId, item });
          } : null
        });
        // Preserve the established Avito field and override behavior after the
        // image-aware pass has generated the missing images.
        if (record.platform === 'avito' && merged.sourceFormat === 'avito') {
          if (requiresBranding && /<Ad\b[^>]*>[\s\S]*?<\/Ad>/gi.test(sourceXml)) {
            const ads = sourceXml.match(/<Ad\b[^>]*>[\s\S]*?<\/Ad>/gi) || [];
            if (ads.some(ad => !/<Images\b[^>]*>[\s\S]*?<\/Images>/i.test(ad))) throw Error('В источнике отсутствуют изображения. Последняя версия фида сохранена.');
          }
          merged.xml = feedMonitor.mergeFeedXml(sourceXml, merged.xml, manualOverrides).xml;
        }
        await persistFeedXml(record.slug, merged.xml);
        const latest = (await readFeeds()).find(item => item.slug === record.slug) || record;
        await persistFeedRecord({
          ...latest,
          objectCount: merged.sourceObjects || latest.objectCount,
          updatedAt: attemptedAt,
          sourceSyncAt: attemptedAt, sourceSuccessAt: attemptedAt,
          sourceSyncError: "",
          manualOverrides,
          manualOverridesMigrated: true
        });
        console.log(`Source sync: ${record.slug}, objects=${merged.sourceObjects}, imagesPreserved=${merged.matched}, added=${merged.added}`);
      } catch (error) {
        const latest = (await readFeeds()).find(item => item.slug === record.slug) || record;
        await persistFeedRecord({ ...latest, sourceSuccessAt: latest.sourceSuccessAt || (!latest.sourceSyncError ? latest.sourceSyncAt : undefined), sourceSyncAt: attemptedAt, sourceSyncError: error.message });
        console.error(`Source sync failed: ${record.slug}: ${error.message}`);
      }
    }
  } finally {
    syncingPublishedFeeds = false;
  }
}

async function persistLayoutFile(fileName, bytes, contentType) {
  requireWritableStorage();
  if (!usesBlobStorage()) {
    ensureStorage();
    fs.writeFileSync(path.join(LAYOUTS_DIR, fileName), bytes);
    return null;
  }

  return put(`layouts/${fileName}`, bytes, {
    access: "public",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType,
    cacheControlMaxAge: 31536000
  });
}

async function persistLayoutRecord(record) {
  requireWritableStorage();
  if (!usesBlobStorage()) {
    const layouts = readLocalLayoutsIndex().filter(layout => layout.id !== record.id);
    layouts.unshift(record);
    writeLocalLayoutsIndex(layouts);
    return;
  }

  await put(`layout-records/${record.id}.json`, JSON.stringify(record), {
    access: "public",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json; charset=utf-8",
    cacheControlMaxAge: 60
  });
}

async function deleteLayoutRecord(id) {
  const layouts = await readLayouts();
  const target = layouts.find(layout => layout.id === id);
  if (!target) return false;

  if (!usesBlobStorage()) {
    const filePath = path.join(LAYOUTS_DIR, target.fileName || "");
    if (filePath.startsWith(LAYOUTS_DIR) && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    writeLocalLayoutsIndex(layouts.filter(layout => layout.id !== id));
    return true;
  }

  await Promise.allSettled([
    del(`layouts/${target.fileName}`),
    del(`layout-records/${target.id}.json`)
  ]);
  return true;
}

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(type.includes("json") ? JSON.stringify(body) : body);
}

function sendError(res, status, message) {
  send(res, status, { error: message });
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function parseCookies(req) {
  return String(req.headers.cookie || "").split(";").reduce((cookies, part) => {
    const separator = part.indexOf("=");
    if (separator < 0) return cookies;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key) cookies[key] = value;
    return cookies;
  }, {});
}

function signSession(payload) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
}

function createSessionToken(subject) {
  const payload = Buffer.from(JSON.stringify({
    ...subject,
    expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000
  })).toString("base64url");
  return `${payload}.${signSession(payload)}`;
}

function readSession(req) {
  if (!SESSION_SECRET) return null;
  const token = parseCookies(req)[AUTH_COOKIE] || "";
  const [payload, signature] = token.split(".");
  if (!payload || !signature || !safeEqual(signature, signSession(payload))) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (Number(session.expiresAt) <= Date.now()) return null;
    if (APP_MODE === "internal") return session.role === "internal" && session.username === AUTH_USERNAME ? session : null;
    return ["customer", "admin"].includes(session.role) ? session : null;
  } catch {
    return null;
  }
}

function isAuthenticated(req) {
  return Boolean(readSession(req));
}

async function currentActor(req) {
  const session = readSession(req);
  if (!session) return null;
  if (session.role !== "customer") return session;
  const user = await saasStore?.getUser(session.userId);
  return user && user.status !== "blocked" ? { ...session, user } : null;
}

function setSessionCookie(req, res, token, maxAge = SESSION_TTL_SECONDS) {
  const isSecure = Boolean(process.env.VERCEL) || req.headers["x-forwarded-proto"] === "https";
  res.setHeader("Set-Cookie", [
    `${AUTH_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isSecure ? "; Secure" : ""}`
  ]);
}

function parseBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "object") return Promise.resolve(req.body);
    if (String(req.headers["content-type"] || "").toLowerCase().includes("application/x-www-form-urlencoded")) {
      return Promise.resolve(Object.fromEntries(new URLSearchParams(String(req.body))));
    }
    try {
      return Promise.resolve(JSON.parse(String(req.body)));
    } catch {
      return Promise.reject(new Error("Некорректный JSON в запросе."));
    }
  }

  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Фид слишком большой. Максимум 20 МБ для MVP."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        const contentType = String(req.headers["content-type"] || "").toLowerCase();
        if (contentType.includes("application/x-www-form-urlencoded")) {
          resolve(Object.fromEntries(new URLSearchParams(raw)));
        } else {
          resolve(raw ? JSON.parse(raw) : {});
        }
      } catch {
        reject(new Error("Некорректный JSON в запросе."));
      }
    });
    req.on("error", reject);
  });
}

const translitMap = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f",
  х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya"
};

function transliterate(value = "") {
  return String(value).replace(/[а-яё]/gi, char => {
    const lower = char.toLowerCase();
    const next = translitMap[lower] || "";
    return char === lower ? next : next.toUpperCase();
  });
}

function makeSlug(value = "") {
  const cleaned = String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[а-яё]/gi, char => transliterate(char))
    .toLowerCase()
    .replace(/\.(xml|php)$/i, "")
    .replace(/[^a-z0-9-]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || crypto.randomBytes(5).toString("hex");
}

function feedUrl(req, slug) {
  const base = PUBLIC_BASE_URL || `http://${req.headers.host}`;
  return `${base}/f/${slug}.php`;
}

function layoutUrl(req, fileName) {
  const base = PUBLIC_BASE_URL || `http://${req.headers.host}`;
  return `${base}/layouts/${encodeURIComponent(fileName)}`;
}

function imageContentTypeFromPath(value = "") {
  const pathname = (() => {
    try {
      return new URL(value).pathname;
    } catch {
      return value;
    }
  })().toLowerCase();
  if (pathname.endsWith(".png")) return "image/png";
  if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "image/jpeg";
  if (pathname.endsWith(".webp")) return "image/webp";
  if (pathname.endsWith(".gif")) return "image/gif";
  if (pathname.endsWith(".svg")) return "image/svg+xml";
  return "";
}

function urlsFromXmlFragment(xml) {
  return [...String(xml || "").matchAll(/\burl\s*=\s*(["'])(.*?)\1/gi)]
    .map((match) => match[2].trim())
    .filter(Boolean);
}

function assertBrandedLayoutsHaveApartmentSource(xml, sourceUrl) {
  const isProfitbaseFeed = /profitbase\.ru/i.test(String(sourceUrl || "")) || /profitbase\.ru/i.test(xml);
  if (!isProfitbaseFeed) return;

  const ads = String(xml).match(/<Ad\b[^>]*>[\s\S]*?<\/Ad>/gi) || [];
  const invalidAds = [];
  for (const ad of ads) {
    const imageUrls = urlsFromXmlFragment(ad);
    const hasBrandedLayout = imageUrls.some((url) => /\/layouts\/planirovka-na-podlozhke-/i.test(url));
    const hasApartmentSource = imageUrls.some((url) => /\/uploads\/preset\//i.test(url));
    if (hasBrandedLayout && !hasApartmentSource) {
      const id = ad.match(/\b(?:Id|id)\s*=\s*["']([^"']+)/)?.[1] || "без ID";
      invalidAds.push(id);
    }
  }

  if (invalidAds.length) {
    throw new Error(
      `Нельзя опубликовать: у ${invalidAds.length} брендированных объектов нет исходной квартирной планировки (${invalidAds.slice(0, 5).join(", ")}). ` +
      "Обновите источник Profitbase и пересоберите макеты."
    );
  }
}

function validateFeedPayload(payload) {
  const xml = String(payload.xml || "").trim();
  if (!xml) throw new Error("XML фида пустой.");
  if (!xml.includes("<") || !xml.includes(">")) throw new Error("Содержимое не похоже на XML.");
  const platform = String(payload.platform || "cian").trim() || "cian";
  const sourceUrl = String(payload.sourceUrl || "").trim();
  return {
    xml,
    platform,
    sourceUrl,
    name: String(payload.name || "").trim(),
    sourceType: String(payload.sourceType || "").trim()
  };
}

function sanitizeManualOverrides(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const allowedFields = new Set([
    "description", "address", "phone", "price", "latitude", "longitude", "balconyOrLoggia",
    "houseType", "floor", "floorsCount", "rooms", "totalArea", "livingArea", "kitchenArea",
    "flatNumber", "isApartments", "bathroomType", "ceilingHeight", "avitoNewDevelopmentId",
    "avitoBuildingName", "decoration", "houseId", "complexId"
  ]);
  const result = {};
  for (const [externalId, fields] of Object.entries(value)) {
    const id = String(externalId || "").trim().slice(0, 150);
    if (!id || !fields || typeof fields !== "object" || Array.isArray(fields)) continue;
    const cleanFields = {};
    for (const [field, rawValue] of Object.entries(fields)) {
      const normalizedField = field === "HouseType" ? "houseType" : field;
      if (!allowedFields.has(normalizedField) || rawValue === null || rawValue === undefined) continue;
      cleanFields[normalizedField] = String(rawValue).slice(0, normalizedField === "description" ? 20000 : 500);
    }
    if (Object.keys(cleanFields).length) result[id] = cleanFields;
  }
  return result;
}

async function saveFeed(req, payload, existingSlug = "", actor = null) {
  const data = validateFeedPayload(payload);
  const feeds = await readFeeds();
  const now = new Date().toISOString();
  const requestedSlug = existingSlug || payload.slug || data.name || `${data.platform}-${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(3).toString("hex")}`;
  let slug = makeSlug(requestedSlug);
  const existing = feeds.find(feed => feed.slug === slug);
  if (APP_MODE === "external" && existingSlug && existing?.ownerId !== actor?.userId) {
    throw new Error("Фид не найден в вашем аккаунте.");
  }

  if (!existingSlug && existing) {
    slug = `${slug}-${crypto.randomBytes(3).toString("hex")}`;
  }

  const interval = syncInterval(payload.syncInterval, existing?.syncInterval || '720');
  const blob = await persistFeedXml(slug, data.xml);
  const hasManualOverrides = Object.prototype.hasOwnProperty.call(payload, "manualOverrides");
  const manualOverrides = hasManualOverrides
    ? sanitizeManualOverrides(payload.manualOverrides)
    : existing?.manualOverrides || {};

  const record = {
    id: slug,
    slug,
    ownerId: APP_MODE === "external" ? actor?.userId : undefined,
    projectId: APP_MODE === "external" ? String(payload.projectId || "") : undefined,
    platform: data.platform,
    sourceUrl: data.sourceUrl,
    sourceType: data.sourceType,
    syncInterval: interval,
    ...(existing && existing.sourceUrl === data.sourceUrl ? {
      sourceSyncAt: existing.sourceSyncAt, sourceSuccessAt: existing.sourceSuccessAt, sourceSyncError: existing.sourceSyncError
    } : {}),
    name: data.name || `${data.platform} feed`,
    objectCount: Number(payload.objectCount || 0),
    file: `feeds/${slug}.xml`,
    blobUrl: blob?.url || "",
    url: feedUrl(req, slug),
    manualOverrides,
    hiddenComplexes: existingSlug && existing?.hiddenComplexes || [],
    sectionIdRules: Object.prototype.hasOwnProperty.call(payload, "sectionIdRules") ? require("./section-id-rules").sanitize(payload.sectionIdRules) : existing?.sectionIdRules || [],
    manualOverridesMigrated: hasManualOverrides || existing?.manualOverridesMigrated === true,
    updatedAt: now,
    createdAt: existing?.createdAt || now
  };

  await persistFeedRecord(record);
  return record;
}

function validateLayoutPayload(payload) {
  const name = String(payload.name || "").trim();
  const fileName = String(payload.fileName || "").trim();
  const contentType = String(payload.contentType || "").trim();
  const fileBase64 = String(payload.fileBase64 || "").trim();
  const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp", "application/pdf"]);
  if (!name) throw new Error("Укажите название планировки.");
  if (!fileName) throw new Error("Не передано имя файла.");
  if (!allowedTypes.has(contentType)) throw new Error("Поддерживаются PNG, JPG, WebP и PDF.");
  if (!fileBase64) throw new Error("Файл планировки пустой.");

  const ext = path.extname(fileName).toLowerCase();
  const allowedExt = new Set([".png", ".jpg", ".jpeg", ".webp", ".pdf"]);
  if (!allowedExt.has(ext)) throw new Error("Расширение файла должно быть PNG, JPG, WebP или PDF.");

  const bytes = Buffer.from(fileBase64, "base64");
  if (!bytes.length) throw new Error("Файл планировки пустой.");
  if (bytes.length > MAX_LAYOUT_BYTES) throw new Error("Планировка слишком большая. Максимум 12 МБ.");

  return {
    name,
    originalFileName: fileName,
    contentType,
    ext,
    bytes,
    project: String(payload.project || "").trim(),
    building: String(payload.building || "").trim(),
    rooms: String(payload.rooms || "").trim(),
    area: String(payload.area || "").trim(),
    tags: String(payload.tags || "").trim()
  };
}

async function saveLayout(req, payload, actor = null) {
  const data = validateLayoutPayload(payload);
  const now = new Date().toISOString();
  const baseSlug = makeSlug(`${data.name}-${data.rooms || ""}-${data.area || ""}`) || crypto.randomBytes(5).toString("hex");
  const id = `${baseSlug}-${crypto.randomBytes(3).toString("hex")}`;
  const fileName = `${id}${data.ext}`;
  const blob = await persistLayoutFile(fileName, data.bytes, data.contentType);
  const record = {
    id,
    ownerId: APP_MODE === "external" ? actor?.userId : undefined,
    projectId: APP_MODE === "external" ? String(payload.projectId || "") : undefined,
    name: data.name,
    project: data.project,
    building: data.building,
    rooms: data.rooms,
    area: data.area,
    tags: data.tags,
    originalFileName: data.originalFileName,
    fileName,
    contentType: data.contentType,
    size: data.bytes.length,
    url: layoutUrl(req, fileName),
    blobUrl: blob?.url || "",
    updatedAt: now,
    createdAt: now
  };
  await persistLayoutRecord(record);
  return record;
}

function telegramMessage(payload = {}) {
  const lines = [
    "FeedDev: ошибка фида",
    `Проект: ${String(payload.projectName || "без названия").slice(0, 160)}`,
    `Фид: ${String(payload.name || "без названия").slice(0, 160)}`,
    `Площадка: ${String(payload.platform || "не определена").slice(0, 80)}`,
    `Ссылка: ${String(payload.url || "-").slice(0, 500)}`,
    `Ошибка: ${String(payload.error || "неизвестная ошибка").slice(0, 700)}`,
    `Проверка: ${new Date().toLocaleString("ru-RU", { timeZone: "Asia/Yekaterinburg" })}`
  ];
  return lines.join("\n");
}

async function sendTelegramAlert(payload) {
  const chatId = String(payload.telegramChatId || TELEGRAM_CHAT_ID || "").trim();
  if (!telegramAlertsEnabled(chatId)) {
    throw new Error("Telegram-уведомления не настроены. Добавьте TELEGRAM_BOT_TOKEN и укажите ID чата в проекте или TELEGRAM_CHAT_ID на сервере.");
  }

  const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: telegramMessage(payload),
      disable_web_page_preview: true
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok === false) {
    throw new Error(result.description || `Telegram вернул HTTP ${response.status}`);
  }
  return result;
}

function validEmail(value = "") {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value).trim());
}

async function sendEmailAlert(payload) {
  if (!emailAlertsEnabled()) {
    throw new Error("Email-уведомления не настроены. Добавьте SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS и EMAIL_FROM.");
  }
  const emailTo = String(payload.emailTo || "").trim();
  if (!validEmail(emailTo)) throw new Error("Укажите корректный email получателя уведомлений.");
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    disableFileAccess: true,
    disableUrlAccess: true
  });
  return transporter.sendMail({
    from: EMAIL_FROM,
    to: emailTo,
    subject: `FeedDev: ошибка фида «${String(payload.name || "без названия").slice(0, 120)}»`,
    text: telegramMessage(payload)
  });
}

async function sendMonitorAlerts(payload = {}) {
  const telegramOwner = APP_MODE === "external" ? String(payload.ownerId || "") : AUTH_USERNAME;
  const connection=telegramLinks.status(telegramOwner,payload.projectId || '').connected;
  payload={...payload,telegramChatId:connection?.chatId || ''};
  const result = { telegramSent: false, emailSent: false, errors: [] };
  if (payload.telegramEnabled) {
    try {
      if(!connection)throw Error('Подключите Telegram в настройках проекта.');
      await sendTelegramAlert(payload);
      result.telegramSent = true;
    } catch (error) {
      result.errors.push(`Telegram: ${error.message}`);
    }
  }
  if (payload.emailEnabled) {
    try {
      await sendEmailAlert(payload);
      result.emailSent = true;
    } catch (error) {
      result.errors.push(`Email: ${error.message}`);
    }
  }
  return result;
}

function internalPageBootstrap(req, res) {
  const session = readSession(req);
  if (APP_MODE !== "internal" || session?.role !== "internal") return null;
  if (Number(session.expiresAt) - Date.now() < SESSION_TTL_SECONDS * 0.75) {
    const { expiresAt, ...subject } = session;
    setSessionCookie(req, res, createSessionToken(subject));
  }
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  const projects = readLocalProjects();
  const projectSummaries = {};
  const profiles = readBrandProfiles();
  const publishedBySlug = new Map((usesBlobStorage() ? [] : readLocalIndex()).map(feed => [feed.slug, feed]));
  for (const project of projects) {
    const state = readLocalProjectState(project.id);
    const suffix = project.id === "legacy" ? "" : `-${project.id}`;
    const sourceState = state?.values?.[`feed-generator-cian-v2${suffix}`];
    let appState = {};
    try {
      appState = JSON.parse(sourceState || "{}");
    } catch {
      appState = {};
    }
    // Send only catalog metadata, never all apartment workspaces.
    let sources = [];
    try {
      const values = state?.values || {};
      const rows = JSON.parse(values["feed-generator-sources-v1" + suffix] || "[]");
      const workspaces = JSON.parse(values["feed-generator-source-workspaces-v1" + suffix] || "{}");
      sources = rows.map(({id, name, platform, objectCount, publishedUrl, publishedFeedId, interval, updatedAt, error}) => {
        const link = publishedUrl || workspaces[id]?.generatedLink || "";
        const slug = publishedFeedId || workspaces[id]?.generatedFeedId || link.match(/\/f\/([^/?]+)\.(?:php|xml)/i)?.[1];
        const feed = publishedBySlug.get(slug);
        const automatic = feed && feed.sourceType !== "file" && feed.sourceUrl && normalizedUrl(feed.sourceUrl) !== normalizedUrl(feed.url);
        return {
          id, name, platform, objectCount, updatedAt, error, publishedUrl: link,
          interval: feed ? (automatic ? feed.syncInterval || "720" : "manual") : interval,
          branding: Boolean(profiles[slug]?.assetDataUrl), successAt: feed?.sourceSuccessAt || (!feed?.sourceSyncError && feed?.sourceSyncAt),
          syncAt: feed?.sourceSyncAt, syncFailed: Boolean(feed?.sourceSyncError)
        };
      });
    } catch { /* Older records have only the active feed. */ }
    projectSummaries[project.id] = {
      sources,
      platform: appState.activePlatform,
      name: appState.feedName,
      feedUrl: String(appState.feedUrl || ""),
      objectCount: Array.isArray(appState.objects) ? appState.objects.length : 0,
      generatedLink: String(appState.generatedLink || "")
    };
  }
  const projectId = String(requestUrl.searchParams.get("feed") || requestUrl.searchParams.get("project") || "");
  const selectedProject = projects.find(project => project.id === projectId);
  const projectState = selectedProject ? readLocalProjectState(selectedProject.id) : null;
  return { authenticated: true, mode: "internal", role: session.role, projects, projectSummaries, projectId: selectedProject?.id || "", projectState };
}

function serveStatic(req, res, pathname) {
  if (pathname.split('/').some(part=>part.startsWith('.')||part==='data'||part==='node_modules') || !['/','/feed-generator.html','/admin.html','/layout-editor.js','/section-id-rules.js','/layout-editor.css','/monitor-client.js','/robots.txt'].includes(pathname) && !/\.(png|jpe?g|webp|svg|ico|ttf|woff2?)$/i.test(pathname)) return sendError(res,404,'Not found');
  const filePath = pathname === "/" ? path.join(ROOT, "feed-generator.html") : path.join(ROOT, pathname);
  if (!filePath.startsWith(ROOT)) return sendError(res, 403, "Forbidden");
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return sendError(res, 404, "Not found");
  const ext = path.extname(filePath).toLowerCase();
  let body = null;
  if (ext === ".html") {
    body = fs.readFileSync(filePath, "utf8");
    const bootstrap = internalPageBootstrap(req, res);
    if (bootstrap && (pathname === "/" || pathname === "/feed-generator.html")) {
      const serialized = JSON.stringify(bootstrap)
        .replace(/</g, "\\u003c")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
      const script = `<script>window.__FEEDDEV_SERVER_BOOTSTRAP__=${serialized};document.documentElement.dataset.serverAuthenticated="true";</script>`;
      body = body.replace("</head>", `${script}</head>`);
    }
  }
  res.writeHead(200, {
    "Content-Type": mimeTypes[ext] || "application/octet-stream",
    "Cache-Control": ext === ".woff2" ? "public, max-age=31536000, immutable" : "no-store"
  });
  if (body !== null) return res.end(body);
  fs.createReadStream(filePath).pipe(res);
}

async function handleApi(req, res, url) {
  if (req.method === "OPTIONS") return send(res, 204, {});

  if (req.method === "GET" && url.pathname === "/api/health") {
    return send(res, 200, {
      ok: true,
      mode: APP_MODE,
      storage: usesBlobStorage() ? "vercel-blob" : "local",
      feedPublishingReady: usesBlobStorage() || !process.env.VERCEL,
      telegramAlertsReady: telegramAlertsEnabled(),
      emailAlertsReady: emailAlertsEnabled(),
      billingReady: APP_MODE === "external" ? freeKassa.configured() : null
    });
  }

  if (req.method === "GET" && url.pathname === "/api/auth-session") {
    const session = readSession(req);
    const actor = await currentActor(req);
    if (actor && session && Number(session.expiresAt) - Date.now() < SESSION_TTL_SECONDS * 0.75) {
      const { expiresAt, ...subject } = session;
      setSessionCookie(req, res, createSessionToken(subject));
    }
    return send(res, 200, {
      authenticated: Boolean(actor),
      configured: APP_MODE === "external" ? Boolean(saasStore && SESSION_SECRET) : Boolean(AUTH_PASSWORD && AUTH_SECRET),
      mode: APP_MODE,
      role: actor?.role || null,
      user: actor?.user || null,
      subscriptionActive: actor?.user ? isSubscriptionActive(actor.user) : APP_MODE === "internal",
      plan: APP_MODE === "external" ? PLAN : null
    });
  }

  if (req.method === "POST" && url.pathname === "/api/auth-register") {
    if (APP_MODE !== "external" || !saasStore) return sendError(res, 404, "Регистрация недоступна.");
    const payload = await parseBody(req);
    const user = await saasStore.register(payload);
    setSessionCookie(req, res, createSessionToken({ role: "customer", userId: user.id }));
    return send(res, 201, { authenticated: true, user, subscriptionActive: false, plan: PLAN });
  }

  if (req.method === "POST" && url.pathname === "/api/auth-login") {
    const payload = await parseBody(req);
    if (APP_MODE === "external") {
      if (!saasStore || !SESSION_SECRET) return sendError(res, 503, "Внешний контур ещё не настроен.");
      const email = normalizeEmail(payload.email || payload.username);
      if (email === EXTERNAL_ADMIN_EMAIL && EXTERNAL_ADMIN_PASSWORD && safeEqual(payload.password || "", EXTERNAL_ADMIN_PASSWORD)) {
        setSessionCookie(req, res, createSessionToken({ role: "admin", email }));
        return send(res, 200, { authenticated: true, role: "admin" });
      }
      const user = await saasStore.authenticate(email, payload.password || "");
      if (!user) return sendError(res, 401, "Неверный email или пароль.");
      setSessionCookie(req, res, createSessionToken({ role: "customer", userId: user.id }));
      return send(res, 200, { authenticated: true, role: "customer" });
    }
    if (!AUTH_PASSWORD || !AUTH_SECRET) return sendError(res, 503, "Вход ещё не настроен на сервере.");
    const usernameMatches = safeEqual(payload.username || "", AUTH_USERNAME);
    const passwordMatches = safeEqual(payload.password || "", AUTH_PASSWORD);
    if (!usernameMatches || !passwordMatches) {
      return sendError(res, 401, "Неверный логин или пароль.");
    }
    setSessionCookie(req, res, createSessionToken({ role: "internal", username: AUTH_USERNAME }));
    return send(res, 200, { authenticated: true });
  }

  if (req.method === "POST" && url.pathname === "/api/auth-logout") {
    setSessionCookie(req, res, "", 0);
    return send(res, 200, { authenticated: false });
  }

  if (req.method === "GET" && url.pathname === "/api/public-feed") {
    return servePublicFeed(req, res, String(url.searchParams.get("slug") || ""));
  }

  if (req.method === "GET" && url.pathname === "/api/public-layout") {
    return servePublicLayout(req, res, String(url.searchParams.get("file") || ""));
  }

  if (req.method === "POST" && url.pathname === "/api/billing/freekassa/callback") {
    if (APP_MODE !== "external" || !saasStore || !freeKassa.configured()) return sendError(res, 503, "Касса не настроена.");
    const payload = await parseBody(req);
    if (!freeKassa.verifyNotification(payload)) return sendError(res, 403, "Неверная подпись уведомления.");
    const orderId = String(payload.MERCHANT_ORDER_ID || payload.order_id || "");
    await saasStore.completePayment(orderId, payload.intid || payload.INTID || "", payload.AMOUNT || payload.amount);
    return send(res, 200, "YES", "text/plain; charset=utf-8");
  }

  const actor = await currentActor(req);
  if (!actor) {
    return sendError(res, 401, "Требуется вход в сервис.");
  }

  if (url.pathname === "/api/brand-profile") {
    const requestedSlug = String(url.searchParams.get("slug") || "").trim();
    if (req.method === "GET") {
      if (!requestedSlug) return sendError(res, 400, "Не указан фид для профиля брендинга.");
      const profile = readBrandProfiles()[makeSlug(requestedSlug)] || null;
      return send(res, 200, profile || {});
    }
    if (req.method === "PUT") {
      const payload = await parseBody(req);
      const slug = makeSlug(payload.slug || requestedSlug);
      const profiles = readBrandProfiles();
      const previous = profiles[slug] || {};
      const assetDataUrl = payload.assetDataUrl === undefined ? previous.assetDataUrl || "" : String(payload.assetDataUrl || "");
      if (assetDataUrl.length > 16 * 1024 * 1024) return sendError(res, 413, "Файл подложки слишком большой.");
      if (assetDataUrl && !/^data:image\/(?:png|jpe?g|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(assetDataUrl)) {
        return sendError(res, 400, "Подложка должна быть PNG, JPG, WebP или SVG.");
      }
      profiles[slug] = {
        profile: payload.profile && typeof payload.profile === "object" ? payload.profile : previous.profile || {},
        assetDataUrl,
        updatedAt: new Date().toISOString()
      };
      writeBrandProfiles(profiles);
      return send(res, 200, profiles[slug]);
    }
    return sendError(res, 405, "Метод не поддерживается");
  }

  if (req.method === "GET" && url.pathname === "/api/catalog-status") {
    const catalog = internalPageBootstrap(req, res);
    if (!catalog) return sendError(res,403,"Доступ закрыт");
    return send(res,200,{summaries:catalog.projectSummaries});
  }

  if (req.method === "GET" && url.pathname === "/api/projects") {
    if (APP_MODE === "external") {
      if (actor.role !== "customer") return sendError(res, 403, "Раздел доступен клиентам.");
      return send(res, 200, { projects: await saasStore.listProjects(actor.userId), limit: actor.user.projectLimit || PLAN.minProjects });
    }
    return send(res, 200, { projects: readLocalProjects() });
  }

  if (req.method === "POST" && url.pathname === "/api/projects") {
    const payload = await parseBody(req);
    if (APP_MODE === "external") {
      if (actor.role !== "customer") return sendError(res, 403, "Раздел доступен клиентам.");
      return send(res, 201, await saasStore.createProject(actor.userId, payload.name));
    }
    const id = String(payload.id || crypto.randomUUID()).trim();
    const name = String(payload.name || "").trim().slice(0, 200);
    if (!isSafeProjectId(id) || !name) return sendError(res, 400, "Укажите корректное имя проекта.");
    const projects = readLocalProjects();
    const existing = projects.find(project => project.id === id);
    const record = {
      id,
      name,
      createdAt: existing?.createdAt || String(payload.createdAt || new Date().toISOString()),
      updatedAt: new Date().toISOString()
    };
    writeLocalProjects([record, ...projects.filter(project => project.id !== id)]);
    if (payload.state && typeof payload.state === "object" && !Array.isArray(payload.state)) writeLocalProjectState(id, payload.state);
    return send(res, existing ? 200 : 201, record);
  }

  const projectStateMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/state$/);
  if (projectStateMatch && isSafeProjectId(projectStateMatch[1])) {
    const projectId = projectStateMatch[1];
    if (APP_MODE === "external") {
      if (actor.role !== "customer" || !await saasStore.ownsProject(actor.userId, projectId)) return sendError(res, 403, "Проект недоступен.");
      return sendError(res, 404, "Хранилище состояния проекта недоступно для этого контура.");
    }
    const project = readLocalProjects().find(item => item.id === projectId);
    if (!project) return sendError(res, 404, "Проект не найден.");
    if (req.method === "GET") return send(res, 200, readLocalProjectState(projectId) || {});
    if (req.method === "PUT") {
      const payload = await parseBody(req);
      writeLocalProjectState(projectId, payload);
      const updated = { ...project, updatedAt: new Date().toISOString() };
      writeLocalProjects([updated, ...readLocalProjects().filter(item => item.id !== projectId)]);
      return send(res, 200, updated);
    }
    return sendError(res, 405, "Метод не поддерживается");
  }

  const projectDeleteMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (projectDeleteMatch && isSafeProjectId(projectDeleteMatch[1]) && req.method === "DELETE") {
    const projectId = projectDeleteMatch[1];
    if (APP_MODE === "external") {
      if (actor.role !== "customer") return sendError(res, 403, "Раздел доступен клиентам.");
      const deleted = await saasStore.deleteProject(actor.userId, projectId);
      return send(res, deleted ? 200 : 404, deleted ? { deleted: true } : { error: "Проект не найден." });
    }
    const projects = readLocalProjects();
    const next = projects.filter(project => project.id !== projectId);
    if (next.length === projects.length) return sendError(res, 404, "Проект не найден.");
    writeLocalProjects(next);
    const statePath = localProjectStatePath(projectId);
    if (statePath && fs.existsSync(statePath)) fs.unlinkSync(statePath);
    return send(res, 200, { deleted: true });
  }

  if (APP_MODE === "external" && req.method === "POST" && url.pathname === "/api/billing/checkout") {
    if (actor.role !== "customer") return sendError(res, 403, "Раздел доступен клиентам.");
    if (!freeKassa.configured()) return sendError(res, 503, "FreeKassa ещё не настроена администратором.");
    const payload = await parseBody(req);
    const payment = await saasStore.createPayment(actor.userId, payload.projectCount);
    return send(res, 201, { orderId: payment.orderId, url: freeKassa.checkoutUrl({ ...payment, email: actor.user.email }) });
  }

  if (APP_MODE === "external" && url.pathname === "/api/admin") {
    if (actor.role !== "admin") return sendError(res, 403, "Требуются права администратора.");
    if (req.method === "GET") return send(res, 200, await saasStore.adminSnapshot());
    if (req.method === "PUT") {
      const payload = await parseBody(req);
      return send(res, 200, await saasStore.updateUser(payload.userId, payload));
    }
    return sendError(res, 405, "Метод не поддерживается");
  }

  if (APP_MODE === "external" && actor.role === "customer" && !isSubscriptionActive(actor.user)) {
    return sendError(res, 402, "Для работы с сервисом оплатите тариф от 7 500 ₽ в месяц.");
  }

  if (req.method === "GET" && url.pathname === "/api/feeds") {
    const feeds = await readFeeds();
    return send(res, 200, { feeds: APP_MODE === "external" ? feeds.filter(feed => feed.ownerId === actor.userId) : feeds });
  }

  if (url.pathname === '/api/monitor') {
    if(process.env.VERCEL)return sendError(res,503,'Серверное расписание требует постоянно работающего Node-сервера. На Vercel оно пока не подключено.');
    const project=String(url.searchParams.get('project')||'default');
    if(!/^[a-zA-Z0-9_-]{1,100}$/.test(project))return sendError(res,400,'Некорректный проект');
    if(APP_MODE === "external" && !await saasStore.ownsProject(actor.userId, project))return sendError(res,403,'Проект недоступен.');
    if(req.method==='GET')return send(res,200,{feeds:monitor.read()[project]||[],intervalMinutes:MONITOR_INTERVAL_MINUTES});
    if(req.method==='PUT'){const body=await parseBody(req);return send(res,200,{feeds:monitor.replace(project,body.feeds)});}
    if(req.method==='POST'){const body=await parseBody(req);await monitor.run(project,body.id||null,true);return send(res,200,{feeds:monitor.read()[project]||[]});}
    return sendError(res,405,'Метод не поддерживается');
  }

  if(url.pathname==='/api/telegram-link'){
    const project=String(url.searchParams.get('project')||'');
    if(!/^[a-zA-Z0-9_-]{1,100}$/.test(project))return sendError(res,400,'Некорректный проект');
    if(APP_MODE === "external" && !await saasStore.ownsProject(actor.userId, project))return sendError(res,403,'Проект недоступен.');
    const telegramOwner = APP_MODE === "external" ? actor.userId : AUTH_USERNAME;
    if(req.method==='GET')return send(res,200,{...telegramLinks.status(telegramOwner,project),configured:Boolean(TELEGRAM_BOT_TOKEN)});
    if(req.method==='DELETE')return send(res,200,telegramLinks.disconnect(telegramOwner,project));
    if(req.method==='POST'){
      const body=await parseBody(req);
      if(body.confirmationId)return send(res,200,telegramLinks.confirm(telegramOwner,project,body.confirmationId));
      const bot=await telegramApi('getMe');
      const token=telegramLinks.begin(telegramOwner,project);
      return send(res,200,{url:`https://t.me/${bot.username}?start=${token}`,expiresIn:600});
    }
    return sendError(res,405,'Метод не поддерживается');
  }

  if (req.method === "POST" && url.pathname === "/api/monitor-alert") {
    return sendError(res,410,'Используйте серверную проверку мониторинга.');
  }

  if (req.method === "GET" && url.pathname === "/api/layouts") {
    const layouts = await readLayouts();
    return send(res, 200, { layouts: APP_MODE === "external" ? layouts.filter(layout => layout.ownerId === actor.userId) : layouts });
  }

  if (req.method === "GET" && url.pathname === "/api/layout-image-proxy") {
    return serveImageProxy(res, String(url.searchParams.get("url") || ""));
  }

  if (req.method === "POST" && url.pathname === "/api/layouts") {
    const payload = await parseBody(req);
    if (APP_MODE === "external" && !await saasStore.ownsProject(actor.userId, payload.projectId)) return sendError(res, 403, "Проект недоступен.");
    const record = await saveLayout(req, payload, actor);
    return send(res, 201, record);
  }

  const deleteLayoutMatch = url.pathname.match(/^\/api\/layouts\/([a-z0-9а-яё-]+)$/i);
  if (req.method === "DELETE" && deleteLayoutMatch) {
    if (APP_MODE === "external") {
      const target = (await readLayouts()).find(layout => layout.id === deleteLayoutMatch[1]);
      if (!target || target.ownerId !== actor.userId) return sendError(res, 404, "Планировка не найдена.");
    }
    const deleted = await deleteLayoutRecord(deleteLayoutMatch[1]);
    return send(res, deleted ? 200 : 404, deleted ? { deleted: true } : { error: "Планировка не найдена." });
  }

  if (req.method === "POST" && ["/api/feeds/import", "/api/feeds-import"].includes(url.pathname)) {
    const payload = await parseBody(req);
    const sourceUrl = String(payload.url || "").trim();
    if (!sourceUrl) return sendError(res, 400, "Передайте ссылку на фид.");
    const response = await fetch(sourceUrl, { headers: { "User-Agent": "FeedDev/0.1" } });
    if (!response.ok) return sendError(res, 502, `Источник вернул HTTP ${response.status}`);
    const xml = await response.text();
    return send(res, 200, { xml, sourceUrl });
  }

  if (req.method === "POST" && url.pathname === "/api/feeds") {
    const payload = await parseBody(req);
    if (APP_MODE === "external" && !await saasStore.ownsProject(actor.userId, payload.projectId)) return sendError(res, 403, "Проект недоступен.");
    const record = await saveFeed(req, payload, "", actor);
    return send(res, 201, record);
  }

  if (req.method === "PUT" && url.pathname === "/api/feeds" && url.searchParams.get("slug")) {
    const payload = await parseBody(req);
    if (APP_MODE === "external" && !await saasStore.ownsProject(actor.userId, payload.projectId)) return sendError(res, 403, "Проект недоступен.");
    const record = await saveFeed(req, payload, url.searchParams.get("slug"), actor);
    return send(res, 200, record);
  }

  const visibility = url.pathname.match(/^\/api\/feeds\/([a-z0-9а-яё-]+)\/visibility$/i);
  if (req.method === 'PUT' && visibility) {
    const payload = await parseBody(req);
    const record = (await readFeeds()).find(feed => feed.slug === visibility[1]);
    if (!record || (APP_MODE === 'external' && record.ownerId !== actor.userId)) return sendError(res, 404, 'Фид не найден');
    const key = String(payload.key || '').trim().toLowerCase();
    if (!key || typeof payload.hidden !== 'boolean' || !Array.isArray(payload.ids)) return sendError(res, 400, 'Выберите ЖК');
    const xml = await readPublishedFeedXml(record);
    const ids = new Set(payload.ids.map(String));
    const items = require('./feed-codec').parseXmlFile(xml).objects;
    const matched = items.filter(item => ids.has(item.externalId) || publicationKey(item) === key);
    if (payload.hidden && !matched.length) return sendError(res, 409, 'Сначала обновите фид по постоянной ссылке');
    const hiddenComplexes = (record.hiddenComplexes || []).filter(rule => rule.key !== key);
    if (payload.hidden) hiddenComplexes.push({ key, ids: matched.map(item => item.externalId) });
    const updated = { ...record, hiddenComplexes };
    const filtered = visibleXml(updated, xml);
    await persistFeedRecord(updated);
    return send(res, 200, { hiddenComplexes, count: require('./feed-platform-sync').blocks(filtered, record.platform).length });
  }

  const scheduleMatch = url.pathname.match(/^\/api\/feeds\/([a-z0-9а-яё-]+)\/schedule$/i);
  if (req.method === 'PUT' && scheduleMatch) {
    const record = (await readFeeds()).find(feed => feed.slug === scheduleMatch[1]);
    if (!record || (APP_MODE === 'external' && record.ownerId !== actor.userId)) return sendError(res, 404, 'Опубликованный фид не найден.');
    const payload = await parseBody(req);
    let interval;
    try { interval = syncInterval(payload.interval, ''); }
    catch (error) { return sendError(res, 400, error.message); }
    if (!interval) return sendError(res, 400, 'Выберите частоту обновления.');
    let sourceUrl = record.sourceUrl;
    if (payload.sourceUrl !== undefined) {
      try {
        const parsed = new URL(String(payload.sourceUrl));
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
        sourceUrl = parsed.href;
      } catch { return sendError(res, 400, 'Укажите корректную HTTP(S)-ссылку на источник.'); }
    }
    const next = { ...record, sourceUrl, sourceType: payload.sourceUrl ? "url" : record.sourceType, syncInterval: interval };
    if (sourceUrl !== record.sourceUrl) {
      delete next.sourceSyncAt;
      delete next.sourceSuccessAt;
      delete next.sourceSyncError;
    }
    await persistFeedRecord(next);
    return send(res, 200, { interval });
  }

  const updateMatch = url.pathname.match(/^\/api\/feeds\/([a-z0-9а-яё-]+)$/i);
  if (req.method === "PUT" && updateMatch) {
    const payload = await parseBody(req);
    if (APP_MODE === "external" && !await saasStore.ownsProject(actor.userId, payload.projectId)) return sendError(res, 403, "Проект недоступен.");
    const record = await saveFeed(req, payload, updateMatch[1], actor);
    return send(res, 200, record);
  }

  return sendError(res, 404, "API route not found");
}

function publicationKey(item) {
  return String(item.complexName || item.buildingName || (item.avitoNewDevelopmentId ? 'Новостройка Avito ' + item.avitoNewDevelopmentId : item.address) || 'Без названия').trim().toLowerCase();
}

// Keep the full XML for sync and restoration, filter only the public representation.
function visibleXml(record, xml) {
  if (!record?.hiddenComplexes?.length) return xml;
  const keys = new Set(record.hiddenComplexes.map(rule => rule.key));
  const ids = new Set(record.hiddenComplexes.flatMap(rule => rule.ids));
  const items = require('./feed-codec').parseXmlFile(xml).objects;
  const blocks = require('./feed-platform-sync').blocks(xml, record.platform);
  if (items.length !== blocks.length) throw Error('Не удалось проверить состав фида');
  let result = '', offset = 0;
  blocks.forEach(({ index, end }, i) => {
    if (!ids.has(items[i].externalId) && !keys.has(publicationKey(items[i]))) return;
    result += xml.slice(offset, index);
    offset = end;
  });
  return result + xml.slice(offset);
}

async function servePublicFeed(req, res, slug) {
  if (!/^[a-z0-9а-яё-]+$/i.test(slug)) return sendError(res, 400, "Invalid feed slug");
  const record = (await readFeeds()).find(feed => feed.slug === slug);
  if (usesBlobStorage() && !record?.blobUrl && !record?.url) return sendError(res, 404, "Feed not found");
  const xml = await readPublishedFeedXml(record || { slug });
  if (!xml) return sendError(res, 404, "Feed not found");
  const output = normalizeCianFeed(visibleXml(record, xml));
  res.writeHead(200, {
    "Content-Type": "application/xml; charset=utf-8",
    "Cache-Control": "no-cache"
  });
  return res.end(req.method === 'HEAD' ? undefined : output);
}

async function servePublicLayout(req, res, fileName) {
  fileName = decodeURIComponent(fileName);
  if (!/^[a-z0-9а-яё-]+\.(png|jpe?g|webp|pdf)$/i.test(fileName)) {
    return sendError(res, 400, "Invalid layout file name");
  }
  const ext = path.extname(fileName).toLowerCase();
  if (usesBlobStorage()) {
    const record = (await readLayouts()).find(layout => layout.fileName === fileName);
    if (!record?.blobUrl) return sendError(res, 404, "Layout not found");
    const response = await fetch(record.blobUrl, { cache: "no-store" });
    if (!response.ok) return sendError(res, 502, "Layout storage is unavailable");
    res.writeHead(200, {
      "Content-Type": record.contentType || mimeTypes[ext] || "application/octet-stream",
      "Cache-Control": "public, max-age=31536000"
    });
    if (req.method === "HEAD") {
      await response.body?.cancel();
      return res.end();
    }
    return res.end(Buffer.from(await response.arrayBuffer()));
  }
  const filePath = path.join(LAYOUTS_DIR, fileName);
  if (!filePath.startsWith(LAYOUTS_DIR) || !fs.existsSync(filePath)) return sendError(res, 404, "Layout not found");
  res.writeHead(200, {
    "Content-Type": mimeTypes[ext] || "application/octet-stream",
    "Cache-Control": "public, max-age=31536000"
  });
  if (req.method === "HEAD") return res.end();
  return fs.createReadStream(filePath).pipe(res);
}

async function serveImageProxy(res, sourceUrl) {
  let parsed;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    return sendError(res, 400, "Некорректная ссылка на изображение.");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    return sendError(res, 400, "Поддерживаются только http и https ссылки.");
  }

  const response = await fetch(parsed.href, {
    cache: "no-store",
    headers: { "User-Agent": "FeedDev/0.1" }
  });
  if (!response.ok) return sendError(res, 502, `Источник изображения вернул HTTP ${response.status}`);

  const headerContentType = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const inferredContentType = imageContentTypeFromPath(parsed.href);
  const contentType = headerContentType.startsWith("image/") ? headerContentType : inferredContentType;
  if (!contentType.startsWith("image/")) {
    return sendError(res, 400, `Ссылка должна вести на изображение планировки. Источник вернул Content-Type: ${headerContentType || "не указан"}.`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_LAYOUT_BYTES) return sendError(res, 413, "Изображение слишком большое. Максимум 12 МБ.");

  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*"
  });
  return res.end(bytes);
}

async function handleRequest(req, res) {
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive, nosnippet");
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const publicFeedMatch = url.pathname.match(/^\/f\/([a-z0-9а-яё-]+)\.(php|xml)$/i);
    const publicLayoutMatch = url.pathname.match(/^\/layouts\/([^/]+)$/i);

    if (publicFeedMatch && (req.method === "GET" || req.method === "HEAD")) {
      return servePublicFeed(req, res, publicFeedMatch[1]);
    }

    if (publicLayoutMatch && ["GET", "HEAD"].includes(req.method)) {
      return servePublicLayout(req, res, publicLayoutMatch[1]);
    }

    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    return serveStatic(req, res, decodeURIComponent(url.pathname));
  } catch (error) {
    return sendError(res, 500, error.message || "Server error");
  }
}

if (require.main === module) {
  http.createServer(handleRequest).listen(PORT, () => {
    ensureStorage();
    console.log(`FeedDev server is running on http://localhost:${PORT}`);
    const tick=()=>Promise.all([
      monitor.run().catch(error=>console.error('Monitor:',error.message)),
      syncPublishedFeeds().catch(error=>console.error('Source sync:',error.message))
    ]);
    tick();setInterval(tick,60000).unref();
    pollTelegram();setInterval(pollTelegram,25000).unref();
  });
}

module.exports = handleRequest;
