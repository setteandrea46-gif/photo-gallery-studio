const CONTACT_SHEET = "";

const responseJson = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json; charset=utf-8" },
});

function embeddedPngResponse(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable" } });
}

const escapeHtml = (value = "") => String(value).replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);

const FIREBASE_API_KEY = "AIzaSyDow_4UdeQxVatDRN4TRYB_dIAzzIPIf8c";

async function currentUser(request, env) {
  const token = readCookie(request, "admin_session");
  if (!token) return { id: "", email: "" };
  const session = await env.DB.prepare("SELECT firebase_uid,email,expires_at FROM admin_sessions WHERE token_hash=?")
    .bind(await digest(token)).first();
  if (!session || session.expires_at <= new Date().toISOString()) return { id: "", email: "" };
  return { id: session.firebase_uid, email: session.email };
}

async function requireUser(request, env) {
  const user = await currentUser(request, env);
  if (!user.id) throw new Response("Autenticazione richiesta", { status: 401 });
  return user;
}

async function requireAdmin(request, env) {
  const user = await requireUser(request, env);
  const admin = await env.DB.prepare("SELECT email FROM site_admins WHERE email = ? COLLATE NOCASE")
    .bind(user.email).first();
  if (!admin) throw new Response(JSON.stringify({ error: "Questo account non è autorizzato." }), {
    status: 403,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
  return user;
}

const makeSlug = (value) => String(value).normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
  .replace(/^-|-$/g, "").slice(0, 64);

const safeColor = (value, fallback) => /^#[0-9a-f]{6}$/i.test(String(value || "")) ? String(value) : fallback;

async function digest(value) {
  const result = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(result)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const demoGallery = {
  id: "demo",
  slug: "serata-villa",
  title: "Serata in Villa",
  description: "Una storia di luce, dettagli e attese.",
  event_date: "20 · 09 · 2026",
  published: 1,
  download_enabled: 0,
  password_hash: null,
  polaroid_expires_at: null,
  photos: Array.from({ length: 36 }, (_, index) => ({ id: `demo-${index + 1}`, sort_order: index })),
  polaroids: [],
  introPhotos: [],
  categories: [],
};

const defaultGalleryCategories = (title = "Festeggiata") => [
  ["famiglia", "Foto famiglia"], ["festeggiata", title || "Festeggiata"], ["particolari", "Particolari"],
  ["torta", "Torta"], ["balli", "Balli"], ["amici-parenti", "Amici e parenti"], ["ritratti", "Ritratti"],
];

async function ensureGalleryCategories(env, galleryId, title) {
  let result = await env.DB.prepare("SELECT category_key,title,sort_order FROM gallery_categories WHERE gallery_id=? ORDER BY sort_order,created_at").bind(galleryId).all();
  if (!(result.results || []).length) {
    await env.DB.batch(defaultGalleryCategories(title).map(([key, label], index) => env.DB.prepare("INSERT OR IGNORE INTO gallery_categories (id,gallery_id,category_key,title,sort_order) VALUES (?,?,?,?,?)")
      .bind(crypto.randomUUID(), galleryId, key, label, index)));
    result = await env.DB.prepare("SELECT category_key,title,sort_order FROM gallery_categories WHERE gallery_id=? ORDER BY sort_order,created_at").bind(galleryId).all();
  }
  return result.results || [];
}

async function readGallery(env, slug, includeHidden = false) {
  const item = await env.DB.prepare("SELECT * FROM galleries WHERE slug = ?").bind(slug).first();
  if (!item || (!includeHidden && !item.published)) return null;
  const photos = await env.DB.prepare("SELECT * FROM photos WHERE gallery_id = ? AND deleted_at IS NULL ORDER BY sort_order, created_at")
    .bind(item.id).all();
  const polaroids = await env.DB.prepare("SELECT * FROM polaroid_photos WHERE gallery_id = ? AND deleted_at IS NULL ORDER BY sort_order, created_at")
    .bind(item.id).all();
  const introPhotos = await env.DB.prepare("SELECT * FROM intro_photos WHERE gallery_id = ? AND deleted_at IS NULL ORDER BY sort_order, created_at")
    .bind(item.id).all();
  const categories = await env.DB.prepare("SELECT category_key,title,sort_order FROM gallery_categories WHERE gallery_id=? ORDER BY sort_order,created_at")
    .bind(item.id).all();
  return { ...item, photos: photos.results || [], polaroids: polaroids.results || [], introPhotos: introPhotos.results || [], categories: categories.results || [] };
}

async function deleteGalleryWithFiles(env, galleryId) {
  const photos = await env.DB.prepare("SELECT storage_key,thumbnail_key FROM photos WHERE gallery_id=?").bind(galleryId).all();
  const polaroids = await env.DB.prepare("SELECT storage_key FROM polaroid_photos WHERE gallery_id=?").bind(galleryId).all();
  const introPhotos = await env.DB.prepare("SELECT storage_key FROM intro_photos WHERE gallery_id=?").bind(galleryId).all();
  const gallery = await env.DB.prepare("SELECT intro_video_key FROM galleries WHERE id=?").bind(galleryId).first();
  for (const photo of [...(photos.results || []), ...(polaroids.results || []), ...(introPhotos.results || [])]) {
    await env.BUCKET.delete(photo.storage_key);
    if (photo.thumbnail_key) await env.BUCKET.delete(photo.thumbnail_key);
  }
  if (gallery?.intro_video_key) await env.BUCKET.delete(gallery.intro_video_key);
  await env.DB.prepare("DELETE FROM photos WHERE gallery_id=?").bind(galleryId).run();
  await env.DB.prepare("DELETE FROM polaroid_photos WHERE gallery_id=?").bind(galleryId).run();
  await env.DB.prepare("DELETE FROM intro_photos WHERE gallery_id=?").bind(galleryId).run();
  await env.DB.prepare("DELETE FROM galleries WHERE id=?").bind(galleryId).run();
}

let lastExpiryCleanup = 0;
async function cleanupExpiredTrash(env) {
  const photoTrash = await env.DB.prepare("SELECT id,storage_key,thumbnail_key FROM photos WHERE deleted_at IS NOT NULL AND deleted_at < datetime('now','-7 days')").all();
  for (const photo of photoTrash.results || []) {
    await env.BUCKET.delete(photo.storage_key);
    if (photo.thumbnail_key) await env.BUCKET.delete(photo.thumbnail_key);
    await env.DB.prepare("DELETE FROM photos WHERE id=?").bind(photo.id).run();
  }
  const polaroidTrash = await env.DB.prepare("SELECT id,storage_key FROM polaroid_photos WHERE deleted_at IS NOT NULL AND deleted_at < datetime('now','-7 days')").all();
  for (const photo of polaroidTrash.results || []) {
    await env.BUCKET.delete(photo.storage_key);
    await env.DB.prepare("DELETE FROM polaroid_photos WHERE id=?").bind(photo.id).run();
  }
  const introTrash = await env.DB.prepare("SELECT id,storage_key FROM intro_photos WHERE deleted_at IS NOT NULL AND deleted_at < datetime('now','-7 days')").all();
  for (const photo of introTrash.results || []) {
    await env.BUCKET.delete(photo.storage_key);
    await env.DB.prepare("DELETE FROM intro_photos WHERE id=?").bind(photo.id).run();
  }
}

async function cleanupExpiredGalleries(env) {
  if (Date.now() - lastExpiryCleanup < 60_000) return;
  lastExpiryCleanup = Date.now();
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const today = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  await cleanupExpiredTrash(env);
  const expired = await env.DB.prepare("SELECT id FROM galleries WHERE event_expires_at IS NOT NULL AND event_expires_at < ?")
    .bind(today).all();
  for (const gallery of expired.results || []) await deleteGalleryWithFiles(env, gallery.id);
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let value = n;
    for (let bit = 0; bit < 8; bit++) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    table[n] = value >>> 0;
  }
  return table;
})();

function zipBytes(length, writer) {
  const bytes = new Uint8Array(length);
  writer(new DataView(bytes.buffer));
  return bytes;
}

function zipDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function crcUpdate(crc, chunk) {
  let value = crc;
  for (const byte of chunk) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
  return value >>> 0;
}

function safeDownloadName(value, index) {
  const clean = String(value || "polaroid.jpg").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").slice(-120);
  return `${String(index + 1).padStart(3, "0")}-${clean || "polaroid.jpg"}`;
}

function polaroidZipResponse(env, photos, slug) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        const central = [];
        let offset = 0;
        for (let index = 0; index < photos.length; index++) {
          const photo = photos[index];
          const object = await env.BUCKET.get(photo.storage_key);
          if (!object) continue;
          const name = encoder.encode(safeDownloadName(photo.filename, index));
          const stamp = zipDateTime(new Date(photo.created_at || Date.now()));
          const localOffset = offset;
          const local = zipBytes(30, (view) => {
            view.setUint32(0, 0x04034b50, true); view.setUint16(4, 20, true); view.setUint16(6, 0x0808, true);
            view.setUint16(8, 0, true); view.setUint16(10, stamp.time, true); view.setUint16(12, stamp.date, true);
            view.setUint16(26, name.length, true); view.setUint16(28, 0, true);
          });
          controller.enqueue(local); controller.enqueue(name); offset += local.length + name.length;
          let crc = 0xffffffff;
          let size = 0;
          const reader = object.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            crc = crcUpdate(crc, value); size += value.length; offset += value.length; controller.enqueue(value);
          }
          crc = (crc ^ 0xffffffff) >>> 0;
          const descriptor = zipBytes(16, (view) => {
            view.setUint32(0, 0x08074b50, true); view.setUint32(4, crc, true);
            view.setUint32(8, size, true); view.setUint32(12, size, true);
          });
          controller.enqueue(descriptor); offset += descriptor.length;
          const header = zipBytes(46, (view) => {
            view.setUint32(0, 0x02014b50, true); view.setUint16(4, 20, true); view.setUint16(6, 20, true);
            view.setUint16(8, 0x0808, true); view.setUint16(10, 0, true); view.setUint16(12, stamp.time, true);
            view.setUint16(14, stamp.date, true); view.setUint32(16, crc, true); view.setUint32(20, size, true);
            view.setUint32(24, size, true); view.setUint16(28, name.length, true); view.setUint32(42, localOffset, true);
          });
          central.push(header, name);
        }
        const centralOffset = offset;
        let centralSize = 0;
        for (const part of central) { controller.enqueue(part); centralSize += part.length; }
        const entries = central.length / 2;
        const end = zipBytes(22, (view) => {
          view.setUint32(0, 0x06054b50, true); view.setUint16(8, entries, true); view.setUint16(10, entries, true);
          view.setUint32(12, centralSize, true); view.setUint32(16, centralOffset, true);
        });
        controller.enqueue(end); controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(stream, { headers: {
    "content-type": "application/zip",
    "content-disposition": `attachment; filename="${makeSlug(slug) || "polaroid"}.zip"`,
    "cache-control": "private, no-store",
  } });
}

function globalStyles() {
  return `<style>
@import url('https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;1,300&family=Josefin+Sans:wght@200;300;400&display=swap');
:root{--ink:#0a0805;--paper:#f5f0e8;--gold:#c9a96e;--line:#4c443b;color-scheme:dark}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--ink);color:var(--paper);font:300 16px/1.5 'Josefin Sans',sans-serif;overflow-x:hidden;overscroll-behavior-x:none}button,input,textarea,select{font:inherit}button{cursor:pointer}.shell{max-width:1420px;margin:auto;padding:14px 20px 90px}.mast{display:flex;justify-content:center;gap:12px;position:relative;z-index:3}.outline,.gold{border:1px solid #5b5147;background:transparent;color:var(--paper);padding:11px 23px;letter-spacing:.27em;font-size:9px;text-transform:uppercase}.gold{background:var(--gold);border-color:var(--gold);color:var(--ink)}.logo{padding:9px 14px;border:1px solid #5b5147;letter-spacing:.2em;font-size:9px}.print{text-align:center;margin:21px auto 7px;display:block;background:none;border:0;color:var(--paper);letter-spacing:.23em;font-size:9px}.print b{display:block;color:var(--gold);border-bottom:1px solid var(--gold);font-weight:300}.timeline{height:34px;display:flex;align-items:end;gap:4px;border-bottom:1px solid #3d362f}.timeline i{flex:1;height:3px;background:#655d55}.timeline i:nth-child(4n){height:18px}.timeline i:nth-child(7n){height:28px;background:var(--gold)}.chapters{display:flex;gap:7px;overflow:auto;padding:7px 0 28px;scrollbar-width:none}.chapters button{white-space:nowrap;border:1px solid #62594f;border-radius:99px;background:#0d0a08;color:#bbb1a8;padding:6px 13px;font-size:10px}.chapter{font:italic 300 clamp(38px,7vw,90px)/1 'Cormorant Garamond',serif;text-align:center;margin:55px 0 28px}.grid{display:grid;grid-template-columns:repeat(12,1fr);gap:18px 14px;align-items:start}.card{--rotation:0deg;grid-column:span 4;position:relative;border:0;background:#eee9df;padding:8px 8px 27px;transform:rotate(var(--rotation));box-shadow:0 12px 26px #0008;color:#18130f;transition:transform .25s,box-shadow .25s}.card:nth-child(5n+1){--rotation:-.7deg}.card:nth-child(7n){--rotation:.9deg}.card:hover{transform:translateY(-5px);box-shadow:0 18px 34px #000c}.card.wide{grid-column:span 6}.card.tall .picture{aspect-ratio:3/4}.picture{display:block;aspect-ratio:4/3;background:url('${CONTACT_SHEET}');background-size:400% 300%;background-position:var(--x) var(--y)}.number{position:absolute;bottom:7px;left:10px;font-size:8px;letter-spacing:.17em}.selected{outline:3px solid var(--gold)}.selected:after{content:'✓';position:absolute;right:12px;top:12px;background:var(--gold);color:#111;width:28px;height:28px;display:grid;place-items:center;border-radius:50%}.closing{text-align:center;padding:110px 15px 30px}.closing h2{font:italic 300 clamp(75px,13vw,170px)/.8 'Cormorant Garamond',serif;margin:0}.closing p{font-size:9px;letter-spacing:.2em}.intro{position:fixed;inset:0;z-index:30;display:grid;place-items:center;background:#080705;transition:opacity 1s;overflow:hidden;touch-action:pan-y}.intro.hide{opacity:0;pointer-events:none}.intro-bg{position:absolute;inset:0;background:linear-gradient(#0006,#0009),url('${CONTACT_SHEET}');background-size:400% 300%;animation:frames 14s steps(1) infinite,ken 6s ease-in-out infinite alternate}.intro-copy{z-index:1;text-align:center}.intro-copy small{letter-spacing:.5em;font-size:9px}.intro h1{font:300 clamp(58px,11vw,150px)/.78 'Cormorant Garamond',serif;margin:22px 0 42px}.skip{position:absolute;z-index:2;right:22px;bottom:22px}.enter{border:1px solid #887b70;background:#1115;color:#fff;padding:14px 36px;letter-spacing:.4em;font-size:9px}.intro-photo-button,.swipe-hint{display:none}@keyframes frames{0%{background-position:0 0}25%{background-position:66% 0}50%{background-position:0 50%}75%{background-position:100% 100%}}@keyframes ken{to{transform:scale(1.05)}}@keyframes swipeUp{0%,100%{transform:translateY(5px);opacity:.35}50%{transform:translateY(-5px);opacity:1}}
.lightbox{position:fixed;inset:0;z-index:40;background:#050403;display:none}.lightbox.open{display:grid;grid-template-columns:1fr minmax(280px,720px) 1fr}.lightbox-picture{background:url('${CONTACT_SHEET}');background-size:400% 300%;background-position:var(--x) var(--y)}.lightbox-close,.lightbox-next,.lightbox-prev,.lightbox-download{position:absolute;z-index:2;color:#fff;background:#1118;border:1px solid #ffffff35;border-radius:99px}.lightbox-close{top:18px;left:20px;border:0;background:none;font-size:26px}.lightbox-next,.lightbox-prev{top:48%;width:46px;height:46px}.lightbox-next{right:18px}.lightbox-prev{left:18px}.lightbox-download{bottom:20px;left:50%;transform:translateX(-50%);padding:11px 22px}.lightbox-count{position:absolute;top:22px;left:50%;transform:translateX(-50%);font-size:9px;letter-spacing:.2em}.selection-done{position:fixed;bottom:15px;left:50%;transform:translateX(-50%);z-index:10;display:none}.selecting .selection-done{display:block}
.admin{max-width:1180px;margin:auto;padding:32px 20px 80px}.admin-head{display:flex;justify-content:space-between;align-items:end;border-bottom:1px solid #3d362f;padding-bottom:22px}.admin h1{font:300 58px 'Cormorant Garamond';margin:0}.admin-grid{display:grid;grid-template-columns:360px 1fr;gap:28px;margin-top:28px}.panel{border:1px solid #3d362f;padding:20px;background:#0f0c09}.panel h2{font:300 30px 'Cormorant Garamond';margin-top:0}.field{display:grid;gap:6px;margin:12px 0}.field label,.status{font-size:9px;letter-spacing:.16em;color:#c9a96e}.field input,.field textarea,.field select{width:100%;background:#15110e;border:1px solid #51483f;color:#fff;padding:10px}.checks{display:flex;gap:18px;font-size:11px;margin:15px 0}.gallery-row{display:grid;grid-template-columns:1fr auto;gap:10px;border-bottom:1px solid #332d28;padding:14px 0}.gallery-row strong{font:300 24px 'Cormorant Garamond'}.upload-drop{display:block;border:1px dashed #665e55;padding:25px;text-align:center}.progress{height:4px;background:#28221d;margin:10px 0}.progress i{display:block;height:100%;width:0;background:var(--gold)}.danger{color:#e19983}.photo-list{display:grid;gap:7px;margin-top:15px}.photo-item{display:flex;justify-content:space-between;gap:8px;border:1px solid #3a332d;padding:8px;font-size:10px}
@media(max-width:900px){.card{grid-column:span 6}.card.wide{grid-column:span 12}.admin-grid{grid-template-columns:1fr}.lightbox.open{grid-template-columns:0 1fr 0}.mast{flex-wrap:wrap}}
@media(max-width:620px){body{font-size:16px}.shell{padding:calc(10px + env(safe-area-inset-top)) 8px calc(72px + env(safe-area-inset-bottom))}.mast{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;align-items:stretch}.mast>*{min-height:44px;display:flex;align-items:center;justify-content:center;text-align:center}.mast .brand-logo{grid-column:1/-1;margin:4px auto}.grid{gap:12px 7px}.card{padding:5px 5px 23px;box-shadow:0 8px 18px #0009}.card:hover{transform:rotate(var(--rotation))}.card.landscape{grid-column:span 12}.card.portrait,.card.square{grid-column:span 6}.chapter{font-size:clamp(43px,15vw,68px);margin:48px 0 24px}.print{font-size:10px;line-height:1.6;margin:20px auto 16px}.outline,.gold{padding:11px 10px;font-size:9px;line-height:1.35}.intro{min-height:100dvh}.intro-copy{width:min(88vw,520px);padding:0 12px}.intro h1{font-size:clamp(60px,20vw,92px);margin:20px 0 28px}.intro-copy small{font-size:10px;letter-spacing:.36em}.intro .enter{display:none}.intro-photo-button{display:block;position:absolute;z-index:3;top:calc(16px + env(safe-area-inset-top));right:16px;min-width:76px;min-height:44px;border:1px solid #ffffff80;background:#090705a8;color:#fff;letter-spacing:.25em;font-size:10px;backdrop-filter:blur(10px)}.swipe-hint{display:flex;position:absolute;z-index:3;left:50%;bottom:calc(28px + env(safe-area-inset-bottom));transform:translateX(-50%);align-items:center;flex-direction:column;gap:8px;white-space:nowrap;pointer-events:none}.swipe-hint .swipe-arrow{font:300 28px/1 Arial,sans-serif;letter-spacing:0;animation:swipeUp 1.5s ease-in-out infinite}.swipe-hint span:last-child{font-size:9px;letter-spacing:.23em}.intro .skip{display:none}.intro .polaroid-entry{left:16px;right:auto;top:calc(16px + env(safe-area-inset-top));bottom:auto;min-height:44px;display:flex;align-items:center}.lightbox-close{top:calc(12px + env(safe-area-inset-top));left:12px;min-width:48px;min-height:48px}.lightbox-next,.lightbox-prev{width:52px;height:52px}.lightbox-next{right:10px}.lightbox-prev{left:10px}.lightbox-count{top:calc(24px + env(safe-area-inset-top))}.lightbox-download{bottom:calc(18px + env(safe-area-inset-bottom));min-height:46px}.closing{padding:80px 15px 30px}.closing h2{font-size:88px}.admin h1{font-size:44px}.admin-head{align-items:start;gap:15px}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
.picture{width:100%;object-fit:contain;background-color:#111;background-image:var(--photo,linear-gradient(145deg,#d9d1c7,#8d8276 52%,#28231f));background-size:var(--photo-size,cover)}.card.landscape{grid-column:span 6}.card.landscape .picture{aspect-ratio:4/3}.card.portrait{grid-column:span 3}.card.portrait .picture{aspect-ratio:3/4}.card.square{grid-column:span 4}.card.square .picture{aspect-ratio:1}@media(max-width:900px){.card.landscape{grid-column:span 12}.card.portrait,.card.square{grid-column:span 6}}@media(max-width:620px){.card.landscape{grid-column:span 12}.card.portrait,.card.square{grid-column:span 6}}
.card:nth-child(3n+2) .picture{background-image:var(--photo,linear-gradient(35deg,#171410,#9b8b78 55%,#e8e0d7))}.card:nth-child(3n) .picture{background-image:var(--photo,radial-gradient(circle at 65% 35%,#d1b47b,#51463b 30%,#111 70%))}.intro-bg{background-image:linear-gradient(#0006,#0009),var(--intro-photo,radial-gradient(circle at 65% 30%,#7f6c53,#221b15 36%,#070605 75%));background-size:cover;background-position:center}.lightbox-picture{background-image:linear-gradient(145deg,#d9d1c7,#8d8276 52%,#28231f)}
.intro-video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;filter:brightness(.42);z-index:0}.intro-copy,.intro .skip,.intro .polaroid-entry{z-index:2}
.intro-slide{position:absolute;inset:0;background:center/cover no-repeat;opacity:0;transform:scale(1.03);filter:brightness(.42);transition:opacity .7s ease,transform 2.4s ease;z-index:0}.intro-slide.active{opacity:1;transform:scale(1)}
.instagram-float{position:fixed;left:22px;bottom:22px;z-index:35;display:flex;align-items:center;gap:10px;min-height:46px;padding:9px 15px 9px 11px;border:1px solid #ffffff55;background:#090705b8;color:var(--paper);text-decoration:none;backdrop-filter:blur(10px);box-shadow:0 8px 28px #0007;letter-spacing:.12em;font-size:11px;transition:transform .2s,border-color .2s,background .2s}.instagram-float:hover{transform:translateY(-3px);border-color:var(--gold);background:#0d0907e8}.instagram-float svg{width:25px;height:25px;flex:none}.instagram-float span{white-space:nowrap}@media(max-width:620px){.instagram-float{left:12px;bottom:12px;padding:9px;border-radius:50%;min-height:44px}.instagram-float span{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}}
.lightbox.open .lightbox-picture{grid-column:1/-1;width:100%;height:100%;display:grid;place-items:center;overflow:hidden;background:none}.lightbox-image{display:block;max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain}
.brand-logo{display:block;max-width:135px;max-height:42px;object-fit:contain}.admin-nav{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:26px 0}.admin-nav button{padding:15px}.admin-nav button.active{background:var(--gold);border-color:var(--gold);color:var(--ink)}.dashboard-view[hidden]{display:none}.setup-grid{display:grid;grid-template-columns:1fr 1fr;gap:28px}.asset-preview{min-height:150px;border:1px dashed #665e55;display:grid;place-items:center;margin:12px 0;background:#0a0805 center/cover no-repeat}.asset-preview img{max-width:80%;max-height:120px}.color-row{display:grid;grid-template-columns:1fr 60px;gap:10px}.color-row input[type=color]{height:44px;padding:3px}.section-kicker{font-size:9px;letter-spacing:.2em;color:var(--gold);margin-bottom:5px}@media(max-width:700px){.setup-grid{grid-template-columns:1fr}.admin-nav{position:sticky;top:0;z-index:5;background:var(--ink);padding:8px 0}.admin-nav button{padding:11px 5px;font-size:9px}}
.polaroid-entry{position:absolute;z-index:2;right:175px;bottom:22px;text-decoration:none}.polaroid-hero{text-align:center;padding:70px 15px 45px}.polaroid-hero h1{font:italic 300 clamp(58px,10vw,130px)/.85 'Cormorant Garamond',serif;margin:10px 0}.qr-box{background:#fff;padding:14px;display:inline-grid;place-items:center;margin:10px 0}.qr-box canvas{max-width:220px;height:auto!important}@media(max-width:620px){.polaroid-entry{right:22px;bottom:76px}.polaroid-hero{padding-top:45px}}
.event-actions{display:flex;flex-wrap:wrap;gap:7px;justify-content:flex-end}.event-actions a{text-decoration:none}.manager{border:1px solid var(--gold);padding:20px;margin:25px 0;background:#0f0c09}.manager[hidden]{display:none}.manager-head{display:flex;justify-content:space-between;align-items:center;gap:15px}.manager-head h2{margin:0;font:300 34px 'Cormorant Garamond'}.photo-manager{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin-top:15px}.photo-row{display:grid;grid-template-columns:60px 1fr;gap:10px;border:1px solid #3a332d;padding:7px}.photo-thumb{width:60px;height:60px;object-fit:cover;background:#231e19}.photo-meta{min-width:0}.photo-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px}.photo-controls{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px}.photo-controls button{padding:5px 8px;font-size:8px}.cover-tag{color:var(--gold);font-size:8px;letter-spacing:.15em}@media(max-width:700px){.photo-manager{grid-template-columns:1fr}.manager-head{align-items:flex-start}.event-actions{justify-content:flex-start}.gallery-row{grid-template-columns:1fr}}
.video-preview{width:100%;max-height:300px;background:#050403;border:1px solid #3a332d;margin:12px 0;display:none}.video-preview[src]{display:block}
.gallery-row[data-open-event]{cursor:pointer}.gallery-row[data-open-event]:focus{outline:1px solid var(--gold);outline-offset:4px}.category-select{width:100%;margin-top:6px;background:#15110e;border:1px solid #51483f;color:#fff;padding:6px;font-size:9px}
.category-create{display:grid;grid-template-columns:1fr auto;gap:8px}.category-row{display:grid;grid-template-columns:minmax(180px,1fr) auto;gap:10px;align-items:center;border:1px solid #3a332d;padding:8px}.category-row input{width:100%;background:#15110e;border:1px solid #51483f;color:#fff;padding:9px}@media(max-width:700px){.category-create,.category-row{grid-template-columns:1fr}.category-row .photo-controls{margin-top:0}}
.bulk-photo-bar{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:18px 0 4px;padding:12px;border:1px solid #3a332d}.bulk-photo-bar span{margin-right:auto;color:var(--gold);font-size:10px;letter-spacing:.14em}.photo-select{grid-column:1/-1;display:flex;align-items:center;gap:7px;color:var(--gold);font-size:9px;letter-spacing:.14em}.photo-select input{width:18px;height:18px;accent-color:var(--gold)}
.category-box{border:1px solid #4b4036;background:#0b0907;margin-top:16px}.category-box-head{display:grid;grid-template-columns:minmax(180px,1fr) auto;gap:10px;align-items:center;padding:10px;border-bottom:1px solid #332d28}.category-box-head input{width:100%;background:#15110e;border:1px solid #51483f;color:#fff;padding:10px}.category-box-body{padding:12px}.category-box-body[hidden]{display:none}.category-drop{position:relative;display:grid;place-items:center;gap:5px;min-height:112px;margin-bottom:10px;transition:border-color .2s,background .2s}.category-drop.dragging{border-color:var(--gold);background:#c9a96e12}.category-drop strong{font-size:10px;letter-spacing:.22em;color:var(--gold)}.category-drop span{font-size:12px}.category-drop b{text-decoration:underline;font-weight:400}.category-file-input{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}.category-photo-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin-top:12px}.category-empty{padding:16px;border:1px dashed #3d362f;color:#aaa;font-size:12px}.photo-thumb{object-fit:contain;background:#050505}@media(max-width:700px){.category-box-head{grid-template-columns:1fr}.category-photo-grid{grid-template-columns:1fr}.category-drop{min-height:126px}}
.upload-drop.dragging{border-color:var(--gold);background:#c9a96e12}.pending-preview{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:12px 0}.pending-preview:empty{display:none}.pending-preview figure{margin:0;border:1px solid #3a332d;background:#070605;padding:5px;min-width:0}.pending-preview img{display:block;width:100%;height:92px;object-fit:contain;background:#000}.pending-preview figcaption{margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:9px;color:#c9c0b7}.pending-more{display:grid;place-items:center;min-height:92px;border:1px dashed #51483f;color:var(--gold);font-size:10px;letter-spacing:.14em}@media(max-width:700px){.pending-preview{grid-template-columns:repeat(3,minmax(0,1fr))}.pending-preview img{height:82px}}
.storage-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:18px 0}.storage-card{border:1px solid #3d362f;padding:16px;background:#0f0c09}.storage-card strong{display:block;font:300 31px 'Cormorant Garamond';color:#fff;margin-top:5px}.storage-meter{height:12px;border:1px solid #51483f;background:#15110e;margin:14px 0}.storage-meter i{display:block;height:100%;background:var(--gold);width:0}.storage-events{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.storage-event{border:1px solid #3a332d;padding:14px}.storage-event h3{font:300 25px 'Cormorant Garamond';margin:0 0 4px}.archive-toolbar{display:flex;flex-wrap:wrap;align-items:end;gap:12px;margin:18px 0}.archive-toolbar .field{min-width:220px;margin:0}.archive-files{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.archive-file{border:1px solid #3a332d;padding:8px;display:grid;grid-template-columns:70px 1fr;gap:10px;min-width:0}.archive-file img,.archive-placeholder{width:70px;height:70px;object-fit:cover;background:#231e19;display:grid;place-items:center;color:var(--gold);font-size:9px}.archive-file small{display:block;color:#c9a96e;margin-top:4px}.archive-file.trash{opacity:.66}.storage-note{color:#c9c0b7;font-size:13px}@media(max-width:850px){.storage-summary{grid-template-columns:repeat(2,1fr)}.archive-files{grid-template-columns:repeat(2,1fr)}}@media(max-width:560px){.storage-events,.archive-files{grid-template-columns:1fr}.storage-summary{grid-template-columns:1fr 1fr}.storage-card strong{font-size:25px}}
.cipri-mark{position:relative;display:block;flex:0 0 76px;width:76px;height:72px;overflow:hidden}.cipri-mark img{position:absolute;width:147px;height:auto;max-width:none;left:-43px;top:-68px}.cipri-mark.compact{flex-basis:52px;width:52px;height:50px}.cipri-mark.compact img{width:101px;left:-29px;top:-47px}.mobile-story-cover{display:none}.lightbox-brandbar{position:absolute;z-index:3;left:0;right:0;bottom:0;min-height:92px;background:#050505;border-top:1px solid #272727;display:flex;align-items:center;gap:16px;padding:10px max(20px,calc((100vw - 1100px)/2));padding-bottom:calc(10px + env(safe-area-inset-bottom))}.lightbox-brandbar strong{font:300 22px/1 'Cormorant Garamond',serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.lightbox-brandbar .lightbox-download{position:static;transform:none;margin-left:auto;border-radius:0;padding:11px 18px;text-decoration:none;font-size:9px;letter-spacing:.2em}.lightbox.open .lightbox-image{max-height:calc(100% - 104px)}
@media(max-width:620px){.event-page{scroll-snap-type:y proximity}.event-page .intro{position:relative;inset:auto;width:100%;height:100svh;min-height:100svh;scroll-snap-align:start;scroll-snap-stop:always;transition:none}.event-page .intro.hide{opacity:1;pointer-events:auto}.mobile-story-cover{display:block;width:100%;height:auto;min-height:0;background:#050505;border:0;scroll-snap-align:start;overflow:hidden}.mobile-story-brand{display:flex;align-items:center;gap:13px;min-width:0;min-height:106px;background:#050505;border-top:1px solid #272727;border-bottom:1px solid #272727;padding:12px}.mobile-story-title{min-width:0;display:grid;gap:4px}.mobile-story-title small{color:#aaa;font-size:8px;letter-spacing:.18em}.mobile-story-title strong{font:300 20px/1.05 'Cormorant Garamond',serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.mobile-story-next{margin-left:auto;margin-right:7px;color:#aaa;font:300 22px/1 Arial,sans-serif}.lightbox-brandbar{min-height:82px;gap:10px;padding:8px 12px calc(8px + env(safe-area-inset-bottom))}.lightbox-brandbar strong{font-size:18px;max-width:38vw}.lightbox-brandbar .lightbox-download{min-height:42px;display:flex;align-items:center;padding:9px 12px}.lightbox.open .lightbox-image{max-height:calc(100% - 92px)}.lightbox-next,.lightbox-prev{top:44%}}
@media(max-width:620px){.event-page .intro{transition:opacity .55s ease,filter .55s ease,transform .55s ease}.event-page .intro.leaving{opacity:.18;filter:blur(5px) brightness(.45);transform:scale(.985)}.event-page .intro.leaving .intro-copy,.event-page .intro.leaving .intro-photo-button,.event-page .intro.leaving .polaroid-entry,.event-page .intro.leaving .swipe-hint{opacity:0;transition:opacity .3s ease}.event-page .intro-slide,.event-page .intro-bg{transition:opacity .7s ease,transform 2.4s ease}.event-page .intro.leaving .intro-slide,.event-page .intro.leaving .intro-bg{opacity:0}.event-page .mobile-story-cover{opacity:.08;transform:translateY(18px);transition:opacity .75s ease,transform .75s cubic-bezier(.2,.7,.2,1)}.event-page .mobile-story-cover.revealed{opacity:1;transform:none}.event-page .mobile-story-brand{min-height:116px;padding:14px 16px}.event-page .grid{display:block}.event-page .card,.event-page .card.landscape,.event-page .card.portrait,.event-page .card.square{display:block;width:100%;margin:0 0 14px;padding:7px 7px 27px;transform:translateY(22px);opacity:0;box-shadow:0 8px 20px #000b;transition:opacity .72s ease var(--reveal-delay,0ms),transform .72s cubic-bezier(.2,.7,.2,1) var(--reveal-delay,0ms)}.event-page .card.is-visible{opacity:1;transform:none}.event-page .card:hover{transform:none}.event-page .card .picture,.event-page .card.landscape .picture,.event-page .card.portrait .picture,.event-page .card.square .picture{display:block;width:100%;height:auto;max-height:none;aspect-ratio:var(--photo-ratio,4 / 3)!important;object-fit:contain;background:#050505}.event-page .card .picture:not(img){min-height:260px}.event-page .chapter{margin-top:52px}.event-page .lightbox-picture{background:#050505}.event-page .lightbox-image{width:100%;height:100%;object-fit:contain}}
@media(max-width:620px){.polaroid-page .grid{display:block}.polaroid-page .polaroid-hero{padding:70px 8px 54px}.polaroid-page .polaroid-hero h1{font-size:clamp(54px,16vw,76px)}.polaroid-page .card,.polaroid-page .card.landscape,.polaroid-page .card.portrait,.polaroid-page .card.square{display:block;width:100%;margin:0 0 14px;padding:7px 7px 28px;transform:translateY(22px);opacity:0;box-shadow:0 8px 20px #000b;transition:opacity .72s ease var(--reveal-delay,0ms),transform .72s cubic-bezier(.2,.7,.2,1) var(--reveal-delay,0ms)}.polaroid-page .card.is-visible{opacity:1;transform:none}.polaroid-page .card:hover{transform:none}.polaroid-page .card .picture,.polaroid-page .card.landscape .picture,.polaroid-page .card.portrait .picture,.polaroid-page .card.square .picture{display:block;width:100%;height:auto;aspect-ratio:var(--photo-ratio,4 / 3)!important;object-fit:contain;background:#050505}.polaroid-page .lightbox-picture{background:#050505}.polaroid-page .lightbox-image{width:100%;height:100%;object-fit:contain}}
.lightbox.loading .lightbox-picture:after{content:'CARICAMENTO…';position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);color:#fff;font-size:10px;letter-spacing:.22em}.lightbox.loading .lightbox-image{opacity:.15}.lightbox-image{transition:opacity .25s ease}
@media(prefers-reduced-motion:reduce){.event-page .intro,.event-page .intro-slide,.event-page .mobile-story-cover,.event-page .card,.polaroid-page .card{transition:none!important}.event-page .mobile-story-cover,.event-page .card,.polaroid-page .card{opacity:1!important;transform:none!important}}
</style>`;
}
