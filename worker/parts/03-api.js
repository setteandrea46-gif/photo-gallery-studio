function readCookie(request, name) {
  const part = (request.headers.get("cookie") || "").split(";").map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : "";
}

function randomSessionToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function firebaseUser(idToken) {
  if (!idToken) return null;
  const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  if (!response.ok) return null;
  const data = await response.json();
  const user = data.users?.[0];
  return user?.localId && user?.email ? { id: user.localId, email: user.email.toLowerCase() } : null;
}

async function handleAuthApi(request, env, path) {
  if (path === "/api/auth/check-email" && request.method === "POST") {
    const body = await request.json();
    const email = String(body.email || "").trim().toLowerCase();
    const allowed = await env.DB.prepare("SELECT email FROM site_admins WHERE email=? COLLATE NOCASE").bind(email).first();
    return allowed ? responseJson({ ok: true }) : responseJson({ error: "Questa e-mail non è ancora autorizzata dal proprietario." }, 403);
  }

  if (path === "/api/auth/session" && request.method === "POST") {
    const body = await request.json();
    const user = await firebaseUser(String(body.idToken || ""));
    if (!user) return responseJson({ error: "Credenziali non valide." }, 401);
    const allowed = await env.DB.prepare("SELECT email FROM site_admins WHERE email=? COLLATE NOCASE").bind(user.email).first();
    if (!allowed) return responseJson({ error: "Questa e-mail non è autorizzata ad amministrare il sito." }, 403);
    const token = randomSessionToken();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    await env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at<=?").bind(new Date().toISOString()).run();
    await env.DB.prepare("INSERT INTO admin_sessions (token_hash,firebase_uid,email,expires_at) VALUES (?,?,?,?)")
      .bind(await digest(token), user.id, user.email, expiresAt).run();
    return new Response(JSON.stringify({ ok: true, email: user.email }), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "set-cookie": `admin_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`,
      },
    });
  }

  if (path === "/api/auth/logout" && request.method === "POST") {
    const token = readCookie(request, "admin_session");
    if (token) await env.DB.prepare("DELETE FROM admin_sessions WHERE token_hash=?").bind(await digest(token)).run();
    return new Response(JSON.stringify({ ok: true }), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "set-cookie": "admin_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      },
    });
  }

  return responseJson({ error: "Endpoint non trovato" }, 404);
}

async function hasGalleryAccess(request, gallery) {
  if (!gallery.password_hash) return true;
  const token = readCookie(request, `gallery_${gallery.slug}`);
  const [expires, signature] = token.split(".");
  if (!expires || Number(expires) < Date.now()) return false;
  return signature === await digest(`${gallery.password_hash}:${gallery.slug}:${expires}`);
}

async function listStoredObjects(bucket) {
  const objects = [];
  let cursor;
  do {
    const page = await bucket.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
    objects.push(...(page.objects || []));
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  } while (cursor);
  return objects;
}

function accessPage(gallery, error = "") {
  return `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Accesso · ${escapeHtml(gallery.title)}</title>${globalStyles()}</head><body><main class="admin" style="max-width:520px;padding-top:12vh"><section class="panel"><span class="status">GALLERIA PROTETTA</span><h1>${escapeHtml(gallery.title)}</h1><p>Inserisci la password ricevuta dallo studio.</p><form method="post" action="/g/${escapeHtml(gallery.slug)}/access"><div class="field"><label>PASSWORD</label><input name="password" type="password" required autofocus></div><button class="gold">ENTRA</button></form><p class="danger">${escapeHtml(error)}</p></section></main></body></html>`;
}

async function handleAdminApi(request, env, path) {
  const user = await requireAdmin(request, env);
  await env.DB.prepare("INSERT OR REPLACE INTO users (id,email,role,created_at) VALUES (?,?,?,COALESCE((SELECT created_at FROM users WHERE id=?),CURRENT_TIMESTAMP))")
    .bind(user.id, user.email, "admin", user.id).run();

  if (path === "/api/admin/storage" && request.method === "GET") {
    const [objects, galleryResult, photoResult, polaroidResult, introResult, settings] = await Promise.all([
      listStoredObjects(env.BUCKET),
      env.DB.prepare("SELECT id,title,slug,intro_video_key FROM galleries ORDER BY created_at DESC").all(),
      env.DB.prepare("SELECT id,gallery_id,storage_key,thumbnail_key,filename,deleted_at FROM photos ORDER BY created_at DESC").all(),
      env.DB.prepare("SELECT id,gallery_id,storage_key,filename,deleted_at FROM polaroid_photos ORDER BY created_at DESC").all(),
      env.DB.prepare("SELECT id,gallery_id,storage_key,filename,deleted_at FROM intro_photos ORDER BY created_at DESC").all(),
      env.DB.prepare("SELECT logo_url,intro_photo_key FROM site_settings WHERE id='default'").first(),
    ]);
    const objectByKey = new Map(objects.map((object) => [object.key, object]));
    const galleries = (galleryResult.results || []).map((gallery) => ({
      id: gallery.id,
      title: gallery.title,
      slug: gallery.slug,
      usedBytes: 0,
      photoCount: 0,
      polaroidCount: 0,
      introCount: 0,
      videoCount: gallery.intro_video_key ? 1 : 0,
      trashCount: 0,
    }));
    const galleryById = new Map(galleries.map((gallery) => [gallery.id, gallery]));
    const files = [];
    const countedKeys = new Set();
    const sizeOf = (key) => Number(objectByKey.get(key)?.size || 0);
    const countForGallery = (galleryId, key) => {
      if (!key || countedKeys.has(key)) return;
      countedKeys.add(key);
      const gallery = galleryById.get(galleryId);
      if (gallery) gallery.usedBytes += sizeOf(key);
    };
    const addFile = (kind, row) => {
      const gallery = galleryById.get(row.gallery_id);
      if (!gallery || !row.storage_key) return;
      countForGallery(row.gallery_id, row.storage_key);
      if (row.thumbnail_key) countForGallery(row.gallery_id, row.thumbnail_key);
      files.push({
        id: row.id,
        galleryId: row.gallery_id,
        galleryTitle: gallery.title,
        kind,
        filename: row.filename,
        storageKey: row.storage_key,
        sizeBytes: sizeOf(row.storage_key),
        thumbnailBytes: sizeOf(row.thumbnail_key),
        deletedAt: row.deleted_at || null,
        missing: !objectByKey.has(row.storage_key),
      });
      if (row.deleted_at) gallery.trashCount += 1;
    };
    for (const photo of photoResult.results || []) {
      addFile("photo", photo);
      const gallery = galleryById.get(photo.gallery_id);
      if (gallery && !photo.deleted_at) gallery.photoCount += 1;
    }
    for (const photo of polaroidResult.results || []) {
      addFile("polaroid", photo);
      const gallery = galleryById.get(photo.gallery_id);
      if (gallery && !photo.deleted_at) gallery.polaroidCount += 1;
    }
    for (const photo of introResult.results || []) {
      addFile("intro", photo);
      const gallery = galleryById.get(photo.gallery_id);
      if (gallery && !photo.deleted_at) gallery.introCount += 1;
    }
    for (const galleryRow of galleryResult.results || []) {
      if (!galleryRow.intro_video_key) continue;
      countForGallery(galleryRow.id, galleryRow.intro_video_key);
      files.push({
        id: `video-${galleryRow.id}`,
        galleryId: galleryRow.id,
        galleryTitle: galleryRow.title,
        kind: "video",
        filename: galleryRow.intro_video_key.split("/").pop() || "Video introduttivo",
        storageKey: galleryRow.intro_video_key,
        sizeBytes: sizeOf(galleryRow.intro_video_key),
        thumbnailBytes: 0,
        deletedAt: null,
        missing: !objectByKey.has(galleryRow.intro_video_key),
      });
    }
    const brandingKeys = [settings?.logo_url, settings?.intro_photo_key].filter(Boolean);
    const totalBytes = objects.reduce((sum, object) => sum + Number(object.size || 0), 0);
    const referenceLimitBytes = 10 * 1024 * 1024 * 1024;
    const activeFiles = files.filter((file) => !file.deletedAt);
    return responseJson({
      totalBytes,
      referenceLimitBytes,
      estimatedRemainingBytes: Math.max(0, referenceLimitBytes - totalBytes),
      objectCount: objects.length,
      photoCount: activeFiles.filter((file) => file.kind === "photo").length,
      polaroidCount: activeFiles.filter((file) => file.kind === "polaroid").length,
      introCount: activeFiles.filter((file) => file.kind === "intro").length,
      videoCount: activeFiles.filter((file) => file.kind === "video").length,
      trashCount: files.filter((file) => file.deletedAt).length,
      thumbnailCount: (photoResult.results || []).filter((photo) => photo.thumbnail_key).length,
      brandingCount: brandingKeys.length,
      unassignedBytes: objects.filter((object) => !countedKeys.has(object.key)).reduce((sum, object) => sum + Number(object.size || 0), 0),
      galleries,
      files,
      measuredAt: new Date().toISOString(),
    });
  }

  if (path === "/api/admin/collaborators" && request.method === "GET") {
    const result = await env.DB.prepare("SELECT email,created_at FROM site_admins ORDER BY created_at,email").all();
    return responseJson({ currentEmail: user.email, collaborators: result.results || [] });
  }

  if (path === "/api/admin/collaborators" && request.method === "POST") {
    const body = await request.json();
    const email = String(body.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return responseJson({ error: "Inserisci un indirizzo e-mail valido." }, 400);
    await env.DB.prepare("INSERT OR IGNORE INTO site_admins (email,added_by) VALUES (?,?)").bind(email, user.id).run();
    return responseJson({ ok: true, email }, 201);
  }

  const collaboratorMatch = path.match(/^\/api\/admin\/collaborators\/(.+)$/);
  if (collaboratorMatch && request.method === "DELETE") {
    const email = decodeURIComponent(collaboratorMatch[1]).trim().toLowerCase();
    if (email === user.email.toLowerCase()) return responseJson({ error: "Non puoi rimuovere l'account con cui sei collegato." }, 400);
    const count = await env.DB.prepare("SELECT COUNT(*) total FROM site_admins").first();
    if (Number(count?.total || 0) <= 1) return responseJson({ error: "Deve restare almeno un amministratore." }, 400);
    await env.DB.prepare("DELETE FROM site_admins WHERE email = ? COLLATE NOCASE").bind(email).run();
    return responseJson({ ok: true });
  }

  const categoriesMatch = path.match(/^\/api\/admin\/galleries\/([^/]+)\/categories$/);
  if (categoriesMatch && request.method === "GET") {
    const gallery = await env.DB.prepare("SELECT id,title FROM galleries WHERE id=?").bind(categoriesMatch[1]).first();
    if (!gallery) return responseJson({ error: "Evento non trovato." }, 404);
    return responseJson(await ensureGalleryCategories(env, gallery.id, gallery.title));
  }

  if (path === "/api/admin/categories" && request.method === "POST") {
    const body = await request.json();
    const galleryId = String(body.galleryId || ""), title = String(body.title || "").trim().slice(0, 80);
    if (!galleryId || !title) return responseJson({ error: "Scrivi il nome della nuova sezione." }, 400);
    let key = makeSlug(title) || `sezione-${crypto.randomUUID().slice(0, 6)}`;
    const conflict = await env.DB.prepare("SELECT id FROM gallery_categories WHERE gallery_id=? AND category_key=?").bind(galleryId, key).first();
    if (conflict) key = `${key}-${crypto.randomUUID().slice(0, 4)}`;
    const maximum = await env.DB.prepare("SELECT COALESCE(MAX(sort_order),-1) maximum FROM gallery_categories WHERE gallery_id=?").bind(galleryId).first();
    await env.DB.prepare("INSERT INTO gallery_categories (id,gallery_id,category_key,title,sort_order) VALUES (?,?,?,?,?)")
      .bind(crypto.randomUUID(), galleryId, key, title, Number(maximum?.maximum ?? -1) + 1).run();
    return responseJson({ ok: true, category_key: key, title }, 201);
  }

  if (path === "/api/admin/categories/reorder" && request.method === "PUT") {
    const body = await request.json();
    if (!Array.isArray(body.categoryKeys) || body.categoryKeys.length > 100) return responseJson({ error: "Ordine non valido." }, 400);
    await env.DB.batch(body.categoryKeys.map((key, index) => env.DB.prepare("UPDATE gallery_categories SET sort_order=? WHERE gallery_id=? AND category_key=?")
      .bind(index, String(body.galleryId || ""), String(key))));
    return responseJson({ ok: true });
  }

  const categoryMatch = path.match(/^\/api\/admin\/categories\/([^/]+)\/([^/]+)$/);
  if (categoryMatch && request.method === "PATCH") {
    const title = String((await request.json()).title || "").trim().slice(0, 80);
    if (!title) return responseJson({ error: "Il nome della sezione non può essere vuoto." }, 400);
    await env.DB.prepare("UPDATE gallery_categories SET title=? WHERE gallery_id=? AND category_key=?")
      .bind(title, categoryMatch[1], decodeURIComponent(categoryMatch[2])).run();
    return responseJson({ ok: true });
  }

  if (categoryMatch && request.method === "DELETE") {
    const key = decodeURIComponent(categoryMatch[2]);
    const used = await env.DB.prepare("SELECT COUNT(*) total FROM photos WHERE gallery_id=? AND category=? AND deleted_at IS NULL").bind(categoryMatch[1], key).first();
    if (Number(used?.total || 0) > 0) return responseJson({ error: "Sposta prima le fotografie presenti in questa sezione." }, 409);
    await env.DB.prepare("DELETE FROM gallery_categories WHERE gallery_id=? AND category_key=?").bind(categoryMatch[1], key).run();
    return responseJson({ ok: true });
  }

  const polaroidsMatch = path.match(/^\/api\/admin\/galleries\/([^/]+)\/polaroids$/);
  if (polaroidsMatch && request.method === "GET") {
    const result = await env.DB.prepare("SELECT * FROM polaroid_photos WHERE gallery_id=? AND deleted_at IS NULL ORDER BY sort_order,created_at")
      .bind(polaroidsMatch[1]).all();
    return responseJson(result.results || []);
  }

  if (path === "/api/admin/polaroids" && request.method === "POST") {
    const form = await request.formData();
    const galleryId = String(form.get("galleryId") || "");
    const files = form.getAll("files");
    const gallery = await env.DB.prepare("SELECT id FROM galleries WHERE id=?").bind(galleryId).first();
    if (!gallery || files.length < 1 || files.length > 25) return responseJson({ error: "Caricamento non valido." }, 400);
    const maximum = await env.DB.prepare("SELECT COALESCE(MAX(sort_order),-1) maximum FROM polaroid_photos WHERE gallery_id=?").bind(galleryId).first();
    let order = Number(maximum?.maximum ?? -1) + 1;
    for (const file of files) {
      if (!(file instanceof File) || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
        return responseJson({ error: "Sono accettate immagini JPG, PNG o WebP." }, 400);
      }
      const id = crypto.randomUUID();
      const key = `polaroids/${galleryId}/${id}-${makeSlug(file.name) || "polaroid"}`;
      await env.BUCKET.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
      await env.DB.prepare("INSERT INTO polaroid_photos (id,gallery_id,storage_key,filename,mime_type,sort_order) VALUES (?,?,?,?,?,?)")
        .bind(id, galleryId, key, file.name, file.type, order++).run();
    }
    return responseJson({ ok: true, count: files.length }, 201);
  }

  if (path === "/api/admin/polaroids/reorder" && request.method === "PUT") {
    const body = await request.json();
    if (!Array.isArray(body.photoIds) || body.photoIds.length > 2000) return responseJson({ error: "Ordine non valido" }, 400);
    await env.DB.batch(body.photoIds.map((id, index) => env.DB.prepare("UPDATE polaroid_photos SET sort_order=? WHERE id=? AND gallery_id=?")
      .bind(index, id, String(body.galleryId || ""))));
    return responseJson({ ok: true });
  }

  const polaroidPhotoMatch = path.match(/^\/api\/admin\/polaroids\/([^/]+)$/);
  if (polaroidPhotoMatch && request.method === "DELETE") {
    const photo = await env.DB.prepare("SELECT storage_key FROM polaroid_photos WHERE id=? AND deleted_at IS NULL").bind(polaroidPhotoMatch[1]).first();
    if (!photo) return responseJson({ error: "Polaroid non trovata" }, 404);
    await env.DB.prepare("UPDATE polaroid_photos SET deleted_at=CURRENT_TIMESTAMP WHERE id=?").bind(polaroidPhotoMatch[1]).run();
    return responseJson({ ok: true });
  }

  const introPhotosMatch = path.match(/^\/api\/admin\/galleries\/([^/]+)\/intro-photos$/);
  if (introPhotosMatch && request.method === "GET") {
    const result = await env.DB.prepare("SELECT * FROM intro_photos WHERE gallery_id=? AND deleted_at IS NULL ORDER BY sort_order,created_at")
      .bind(introPhotosMatch[1]).all();
    return responseJson(result.results || []);
  }

  if (path === "/api/admin/intro-photos" && request.method === "POST") {
    const form = await request.formData();
    const galleryId = String(form.get("galleryId") || "");
    const files = form.getAll("files");
    const gallery = await env.DB.prepare("SELECT id FROM galleries WHERE id=?").bind(galleryId).first();
    if (!gallery || files.length < 1 || files.length > 25) return responseJson({ error: "Caricamento non valido." }, 400);
    const maximum = await env.DB.prepare("SELECT COALESCE(MAX(sort_order),-1) maximum FROM intro_photos WHERE gallery_id=?").bind(galleryId).first();
    let order = Number(maximum?.maximum ?? -1) + 1;
    for (const file of files) {
      if (!(file instanceof File) || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
        return responseJson({ error: "Sono accettate immagini JPG, PNG o WebP." }, 400);
      }
      const id = crypto.randomUUID();
      const key = `intro-photos/${galleryId}/${id}-${makeSlug(file.name) || "intro"}`;
      await env.BUCKET.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
      await env.DB.prepare("INSERT INTO intro_photos (id,gallery_id,storage_key,filename,mime_type,sort_order) VALUES (?,?,?,?,?,?)")
        .bind(id, galleryId, key, file.name, file.type, order++).run();
    }
    return responseJson({ ok: true, count: files.length }, 201);
  }

  if (path === "/api/admin/intro-photos/reorder" && request.method === "PUT") {
    const body = await request.json();
    if (!Array.isArray(body.photoIds) || body.photoIds.length > 2000) return responseJson({ error: "Ordine non valido" }, 400);
    await env.DB.batch(body.photoIds.map((id, index) => env.DB.prepare("UPDATE intro_photos SET sort_order=? WHERE id=? AND gallery_id=?")
      .bind(index, id, String(body.galleryId || ""))));
    return responseJson({ ok: true });
  }

  const introPhotoMatch = path.match(/^\/api\/admin\/intro-photos\/([^/]+)$/);
  if (introPhotoMatch && request.method === "DELETE") {
    const photo = await env.DB.prepare("SELECT storage_key FROM intro_photos WHERE id=? AND deleted_at IS NULL").bind(introPhotoMatch[1]).first();
    if (!photo) return responseJson({ error: "Foto introduttiva non trovata" }, 404);
    await env.DB.prepare("UPDATE intro_photos SET deleted_at=CURRENT_TIMESTAMP WHERE id=?").bind(introPhotoMatch[1]).run();
    return responseJson({ ok: true });
  }

  const trashMatch = path.match(/^\/api\/admin\/galleries\/([^/]+)\/trash$/);
  if (trashMatch && request.method === "GET") {
    const galleryId = trashMatch[1];
    const [photos, polaroids, introPhotos] = await Promise.all([
      env.DB.prepare("SELECT id,storage_key,thumbnail_key,filename,deleted_at,'photo' kind FROM photos WHERE gallery_id=? AND deleted_at IS NOT NULL").bind(galleryId).all(),
      env.DB.prepare("SELECT id,storage_key,NULL thumbnail_key,filename,deleted_at,'polaroid' kind FROM polaroid_photos WHERE gallery_id=? AND deleted_at IS NOT NULL").bind(galleryId).all(),
      env.DB.prepare("SELECT id,storage_key,NULL thumbnail_key,filename,deleted_at,'intro' kind FROM intro_photos WHERE gallery_id=? AND deleted_at IS NOT NULL").bind(galleryId).all(),
    ]);
    const items = [...(photos.results || []), ...(polaroids.results || []), ...(introPhotos.results || [])]
      .sort((a, b) => String(b.deleted_at).localeCompare(String(a.deleted_at)));
    return responseJson(items);
  }

  const trashItemMatch = path.match(/^\/api\/admin\/trash\/(photo|polaroid|intro)\/([^/]+)(?:\/(restore))?$/);
  if (trashItemMatch) {
    const tables = { photo: "photos", polaroid: "polaroid_photos", intro: "intro_photos" };
    const table = tables[trashItemMatch[1]], id = trashItemMatch[2];
    if (request.method === "POST" && trashItemMatch[3] === "restore") {
      await env.DB.prepare(`UPDATE ${table} SET deleted_at=NULL WHERE id=?`).bind(id).run();
      return responseJson({ ok: true });
    }
    if (request.method === "DELETE" && !trashItemMatch[3]) {
      const item = await env.DB.prepare(`SELECT storage_key${table === "photos" ? ",thumbnail_key" : ""} FROM ${table} WHERE id=? AND deleted_at IS NOT NULL`).bind(id).first();
      if (!item) return responseJson({ error: "Elemento non trovato nel cestino." }, 404);
      await env.BUCKET.delete(item.storage_key);
      if (item.thumbnail_key) await env.BUCKET.delete(item.thumbnail_key);
      await env.DB.prepare(`DELETE FROM ${table} WHERE id=?`).bind(id).run();
      return responseJson({ ok: true });
    }
  }

  if (path === "/api/admin/galleries" && request.method === "GET") {
    const result = await env.DB.prepare("SELECT * FROM galleries ORDER BY created_at DESC").all();
    return responseJson(result.results || []);
  }

  const introVideoMatch = path.match(/^\/api\/admin\/galleries\/([^/]+)\/intro-video$/);
  if (introVideoMatch && request.method === "PUT") {
    const gallery = await env.DB.prepare("SELECT id,intro_video_key FROM galleries WHERE id=?").bind(introVideoMatch[1]).first();
    if (!gallery) return responseJson({ error: "Evento non trovato." }, 404);
    const form = await request.formData();
    const video = form.get("video");
    if (!(video instanceof File) || !video.size) return responseJson({ error: "Scegli un video." }, 400);
    if (!["video/mp4", "video/webm", "video/quicktime"].includes(video.type) || video.size > 90 * 1024 * 1024) {
      return responseJson({ error: "Usa un video MP4, WebM o MOV fino a 90 MB." }, 400);
    }
    const key = `videos/${gallery.id}/${crypto.randomUUID()}-${makeSlug(video.name) || "intro-video"}`;
    await env.BUCKET.put(key, video.stream(), { httpMetadata: { contentType: video.type } });
    await env.DB.prepare("UPDATE galleries SET intro_video_key=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(key, gallery.id).run();
    if (gallery.intro_video_key) await env.BUCKET.delete(gallery.intro_video_key);
    return responseJson({ ok: true, intro_video_key: key });
  }

  if (introVideoMatch && request.method === "DELETE") {
    const gallery = await env.DB.prepare("SELECT id,intro_video_key FROM galleries WHERE id=?").bind(introVideoMatch[1]).first();
    if (!gallery) return responseJson({ error: "Evento non trovato." }, 404);
    await env.DB.prepare("UPDATE galleries SET intro_video_key=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(gallery.id).run();
    if (gallery.intro_video_key) await env.BUCKET.delete(gallery.intro_video_key);
    return responseJson({ ok: true });
  }

  if (path === "/api/admin/galleries" && request.method === "POST") {
    const body = await request.json();
    const title = String(body.title || "").trim();
    const gallerySlug = makeSlug(body.slug || title);
    if (!title || !gallerySlug) return responseJson({ error: "Titolo non valido" }, 400);
    const passwordHash = body.password ? await digest(String(body.password)) : null;
    const eventExpiresAt = /^\d{4}-\d{2}-\d{2}$/.test(String(body.eventExpiresAt || "")) ? String(body.eventExpiresAt) : null;
    const existing = await env.DB.prepare("SELECT id FROM galleries WHERE slug=?").bind(gallerySlug).first();
    if (existing) {
      await env.DB.prepare("UPDATE galleries SET title=?,description=?,event_date=?,event_expires_at=?,published=?,download_enabled=?,password_hash=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
        .bind(title, String(body.description || ""), body.eventDate || null, eventExpiresAt,
          1, body.downloadEnabled ? 1 : 0, passwordHash, existing.id).run();
      await ensureGalleryCategories(env, existing.id, title);
      return responseJson({ id: existing.id, slug: gallerySlug, reused: true });
    }
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO galleries (id,slug,title,description,event_date,event_expires_at,published,download_enabled,password_hash,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(id, gallerySlug, title, String(body.description || ""), body.eventDate || null, eventExpiresAt,
        1, body.downloadEnabled ? 1 : 0, passwordHash, user.id).run();
    await ensureGalleryCategories(env, id, title);
    return responseJson({ id, slug: gallerySlug }, 201);
  }

  const galleryMatch = path.match(/^\/api\/admin\/galleries\/([^/]+)$/);
  if (galleryMatch && request.method === "PATCH") {
    const body = await request.json();
    const current = await env.DB.prepare("SELECT * FROM galleries WHERE id=?").bind(galleryMatch[1]).first();
    if (!current) return responseJson({ error: "Galleria non trovata" }, 404);
    const nextSlug = makeSlug(body.slug ?? current.slug);
    if (!nextSlug) return responseJson({ error: "Slug non valido" }, 400);
    const conflict = await env.DB.prepare("SELECT id FROM galleries WHERE slug=? AND id<>?").bind(nextSlug, galleryMatch[1]).first();
    if (conflict) return responseJson({ error: "Questo slug è già usato da un altro evento." }, 409);
    const passwordHash = body.removePassword ? null : (body.password ? await digest(String(body.password)) : current.password_hash);
    const eventExpiresAt = body.eventExpiresAt === undefined ? current.event_expires_at : (/^\d{4}-\d{2}-\d{2}$/.test(String(body.eventExpiresAt || "")) ? String(body.eventExpiresAt) : null);
    await env.DB.prepare("UPDATE galleries SET slug=?,title=?,description=?,event_date=?,event_expires_at=?,published=?,download_enabled=?,password_hash=?,polaroid_expires_at=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .bind(nextSlug, String(body.title ?? current.title), String(body.description ?? current.description), body.eventDate ?? current.event_date,
        eventExpiresAt,
        body.published === undefined ? current.published : (body.published ? 1 : 0),
        body.downloadEnabled === undefined ? current.download_enabled : (body.downloadEnabled ? 1 : 0),
        passwordHash, body.polaroidExpiresAt === undefined ? current.polaroid_expires_at : (body.polaroidExpiresAt || null), galleryMatch[1]).run();
    return responseJson({ ok: true, slug: nextSlug });
  }

  if (galleryMatch && request.method === "DELETE") {
    await deleteGalleryWithFiles(env, galleryMatch[1]);
    return responseJson({ ok: true });
  }

  const photosMatch = path.match(/^\/api\/admin\/galleries\/([^/]+)\/photos$/);
  if (photosMatch && request.method === "GET") {
    const result = await env.DB.prepare("SELECT * FROM photos WHERE gallery_id=? AND deleted_at IS NULL ORDER BY sort_order").bind(photosMatch[1]).all();
    return responseJson(result.results || []);
  }

  const coverMatch = path.match(/^\/api\/admin\/galleries\/([^/]+)\/cover$/);
  if (coverMatch && request.method === "PUT") {
    const body = await request.json();
    const photo = await env.DB.prepare("SELECT id FROM photos WHERE id=? AND gallery_id=?").bind(String(body.photoId || ""), coverMatch[1]).first();
    if (!photo) return responseJson({ error: "Fotografia non trovata" }, 404);
    await env.DB.prepare("UPDATE galleries SET cover_photo_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(photo.id, coverMatch[1]).run();
    return responseJson({ ok: true });
  }

  if (path === "/api/admin/photos" && request.method === "POST") {
    const form = await request.formData();
    const galleryId = String(form.get("galleryId") || "");
    const files = form.getAll("files");
    const thumbnails = form.getAll("thumbnails");
    const category = String(form.get("category") || "famiglia");
    if (!galleryId || files.length < 1 || files.length > 25) return responseJson({ error: "Caricamento non valido." }, 400);
    const gallery = await env.DB.prepare("SELECT id,title FROM galleries WHERE id=?").bind(galleryId).first();
    if (!gallery) return responseJson({ error: "Evento non trovato." }, 404);
    await ensureGalleryCategories(env, gallery.id, gallery.title);
    const validCategory = await env.DB.prepare("SELECT category_key FROM gallery_categories WHERE gallery_id=? AND category_key=?").bind(galleryId, category).first();
    if (!validCategory) return responseJson({ error: "Sezione fotografica non valida." }, 400);
    const maximum = await env.DB.prepare("SELECT COALESCE(MAX(sort_order),-1) maximum FROM photos WHERE gallery_id=?").bind(galleryId).first();
    let order = Number(maximum?.maximum || -1) + 1;
    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex];
      if (!(file instanceof File) || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
        return responseJson({ error: "Sono accettate immagini JPG, PNG o WebP." }, 400);
      }
      const id = crypto.randomUUID();
      const key = `galleries/${galleryId}/${id}-${makeSlug(file.name) || "photo"}`;
      await env.BUCKET.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
      const thumbnail = thumbnails[fileIndex];
      let thumbnailKey = null;
      if (thumbnail instanceof File && thumbnail.size && ["image/jpeg", "image/png", "image/webp"].includes(thumbnail.type)) {
        thumbnailKey = `thumbnails/${galleryId}/${id}.jpg`;
        await env.BUCKET.put(thumbnailKey, thumbnail.stream(), { httpMetadata: { contentType: thumbnail.type } });
      }
      await env.DB.prepare("INSERT INTO photos (id,gallery_id,storage_key,thumbnail_key,filename,mime_type,sort_order,category) VALUES (?,?,?,?,?,?,?,?)")
        .bind(id, galleryId, key, thumbnailKey, file.name, file.type, order++, category).run();
    }
    return responseJson({ ok: true, count: files.length }, 201);
  }

  if (path === "/api/admin/photos/reorder" && request.method === "PUT") {
    const body = await request.json();
    if (!Array.isArray(body.photoIds) || body.photoIds.length > 2000) return responseJson({ error: "Ordine non valido" }, 400);
    await env.DB.batch(body.photoIds.map((id, index) => env.DB.prepare("UPDATE photos SET sort_order=? WHERE id=? AND gallery_id=?")
      .bind(index, id, String(body.galleryId || ""))));
    return responseJson({ ok: true });
  }

  if (path === "/api/admin/photos/bulk-delete" && request.method === "POST") {
    const body = await request.json();
    const galleryId = String(body.galleryId || "");
    const photoIds = Array.isArray(body.photoIds) ? [...new Set(body.photoIds.map(String))] : [];
    if (!galleryId || !photoIds.length || photoIds.length > 2000) return responseJson({ error: "Selezione non valida." }, 400);
    await env.DB.batch(photoIds.map((id) => env.DB.prepare("UPDATE photos SET deleted_at=CURRENT_TIMESTAMP WHERE id=? AND gallery_id=? AND deleted_at IS NULL")
      .bind(id, galleryId)));
    const gallery = await env.DB.prepare("SELECT cover_photo_id FROM galleries WHERE id=?").bind(galleryId).first();
    if (gallery?.cover_photo_id && photoIds.includes(gallery.cover_photo_id)) {
      await env.DB.prepare("UPDATE galleries SET cover_photo_id=NULL WHERE id=?").bind(galleryId).run();
    }
    return responseJson({ ok: true, count: photoIds.length });
  }

  const photoMatch = path.match(/^\/api\/admin\/photos\/([^/]+)$/);
  if (photoMatch && request.method === "PATCH") {
    const body = await request.json();
    const photo = await env.DB.prepare("SELECT id,gallery_id FROM photos WHERE id=? AND deleted_at IS NULL").bind(photoMatch[1]).first();
    if (!photo) return responseJson({ error: "Fotografia non trovata" }, 404);
    const category = await env.DB.prepare("SELECT category_key FROM gallery_categories WHERE gallery_id=? AND category_key=?")
      .bind(photo.gallery_id, String(body.category || "")).first();
    if (!category) return responseJson({ error: "Sezione non valida." }, 400);
    await env.DB.prepare("UPDATE photos SET category=? WHERE id=?").bind(body.category, photo.id).run();
    return responseJson({ ok: true });
  }

  if (photoMatch && request.method === "DELETE") {
    const photo = await env.DB.prepare("SELECT id,gallery_id,storage_key FROM photos WHERE id=? AND deleted_at IS NULL").bind(photoMatch[1]).first();
    if (!photo) return responseJson({ error: "Fotografia non trovata" }, 404);
    await env.DB.prepare("UPDATE photos SET deleted_at=CURRENT_TIMESTAMP WHERE id=?").bind(photo.id).run();
    await env.DB.prepare("UPDATE galleries SET cover_photo_id=NULL WHERE id=? AND cover_photo_id=?").bind(photo.gallery_id, photo.id).run();
    return responseJson({ ok: true });
  }

  if (path === "/api/admin/settings" && request.method === "GET") {
    const settings = await env.DB.prepare("SELECT * FROM site_settings WHERE id='default'").first();
    return responseJson(settings || {});
  }

  if (path === "/api/admin/settings" && request.method === "PUT") {
    const body = await request.json();
    await env.DB.prepare("UPDATE site_settings SET studio_name=?,contact_email=?,instagram_url=?,copyright_text=?,accent_color=?,background_color=?,text_color=?,updated_at=CURRENT_TIMESTAMP WHERE id='default'")
      .bind(String(body.studioName || "NOME STUDIO"), body.contactEmail || null, body.instagramUrl || null,
        body.copyrightText || null, safeColor(body.accentColor, "#c9a96e"), safeColor(body.backgroundColor, "#0a0805"),
        safeColor(body.textColor, "#f5f0e8")).run();
    return responseJson({ ok: true });
  }

  if (path === "/api/admin/branding-assets" && request.method === "POST") {
    const form = await request.formData();
    const logo = form.get("logo");
    const intro = form.get("intro");
    const current = await env.DB.prepare("SELECT logo_url,intro_photo_key FROM site_settings WHERE id='default'").first();
    let logoKey = current?.logo_url || null;
    let introKey = current?.intro_photo_key || null;
    if (logo instanceof File && logo.size) {
      if (!["image/png", "image/jpeg", "image/webp", "image/svg+xml"].includes(logo.type) || logo.size > 8 * 1024 * 1024) return responseJson({ error: "Logo non valido. Usa PNG, JPG, WebP o SVG fino a 8 MB." }, 400);
      const next = `branding/logo-${crypto.randomUUID()}-${makeSlug(logo.name) || "logo"}`;
      await env.BUCKET.put(next, logo.stream(), { httpMetadata: { contentType: logo.type } });
      if (logoKey) await env.BUCKET.delete(logoKey);
      logoKey = next;
    }
    if (intro instanceof File && intro.size) {
      if (!["image/png", "image/jpeg", "image/webp"].includes(intro.type) || intro.size > 15 * 1024 * 1024) return responseJson({ error: "Foto introduttiva non valida. Usa JPG, PNG o WebP fino a 15 MB." }, 400);
      const next = `branding/intro-${crypto.randomUUID()}-${makeSlug(intro.name) || "intro"}`;
      await env.BUCKET.put(next, intro.stream(), { httpMetadata: { contentType: intro.type } });
      if (introKey) await env.BUCKET.delete(introKey);
      introKey = next;
    }
    if ((!logo || !(logo instanceof File) || !logo.size) && (!intro || !(intro instanceof File) || !intro.size)) return responseJson({ error: "Scegli almeno un file." }, 400);
    await env.DB.prepare("UPDATE site_settings SET logo_url=?,intro_photo_key=?,updated_at=CURRENT_TIMESTAMP WHERE id='default'")
      .bind(logoKey, introKey).run();
    return responseJson({ ok: true, logo_url: logoKey, intro_photo_key: introKey });
  }

  return responseJson({ error: "Endpoint non trovato" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/brand/alessandro-cipri-white.png") return embeddedPngResponse(ALESSANDRO_CIPRI_LOGO_WHITE);
      if (path === "/brand/alessandro-cipri-black.png") return embeddedPngResponse(ALESSANDRO_CIPRI_LOGO_BLACK);
      if (!path.startsWith("/media/") && !path.startsWith("/thumbnail/") && !path.startsWith("/intro-media/") && !path.startsWith("/polaroid-media/") && !path.startsWith("/branding/")) {
        await cleanupExpiredGalleries(env);
      }
      if (path.startsWith("/api/auth/")) return await handleAuthApi(request, env, path);
      if (path.startsWith("/api/admin/")) return await handleAdminApi(request, env, path);
      if (path === "/admin") {
        const user = await currentUser(request, env);
        const page = user.id ? adminPageV3(user) : adminLoginPage();
        return new Response(page, {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (path === "/") return Response.redirect(new URL("/g/serata-villa/view-night", request.url), 302);

      const adminMediaMatch = path.match(/^\/admin-media\/(.+)$/);
      if (adminMediaMatch) {
        await requireAdmin(request, env);
        const key = decodeURIComponent(adminMediaMatch[1]);
        if (!key.startsWith("galleries/") && !key.startsWith("thumbnails/") && !key.startsWith("polaroids/") && !key.startsWith("videos/") && !key.startsWith("intro-photos/")) return new Response("Not found", { status: 404 });
        const object = await env.BUCKET.get(key);
        if (!object) return new Response("Not found", { status: 404 });
        return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType || "application/octet-stream", "cache-control": "private, max-age=300" } });
      }

      const brandingMatch = path.match(/^\/branding\/(.+)$/);
      if (brandingMatch) {
        const key = decodeURIComponent(brandingMatch[1]);
        if (!key.startsWith("branding/")) return new Response("Not found", { status: 404 });
        const object = await env.BUCKET.get(key);
        if (!object) return new Response("Not found", { status: 404 });
        return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType || "application/octet-stream", "cache-control": "public, max-age=3600" } });
      }

      const accessMatch = path.match(/^\/g\/([a-z0-9-]+)\/access$/);
      if (accessMatch && request.method === "POST") {
        const item = await readGallery(env, accessMatch[1], false);
        if (!item) return new Response("Galleria non disponibile", { status: 404 });
        const form = await request.formData();
        if (await digest(String(form.get("password") || "")) !== item.password_hash) {
          return new Response(accessPage(item, "Password non corretta."), { status: 401, headers: { "content-type": "text/html; charset=utf-8" } });
        }
        const expires = Date.now() + 24 * 60 * 60 * 1000;
        const signature = await digest(`${item.password_hash}:${item.slug}:${expires}`);
        return new Response(null, { status: 303, headers: { location: `/g/${item.slug}/view-night`, "set-cookie": `gallery_${item.slug}=${expires}.${signature}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400` } });
      }

      const stableEventMatch = path.match(/^\/evento\/([^/]+)$/);
      if (stableEventMatch) {
        const gallery = await env.DB.prepare("SELECT slug FROM galleries WHERE id=?").bind(stableEventMatch[1]).first();
        if (!gallery) return new Response("Galleria non disponibile", { status: 404 });
        return Response.redirect(new URL(`/g/${gallery.slug}/view-night`, request.url), 302);
      }

      const mediaMatch = path.match(/^\/media\/(.+)$/);
      if (mediaMatch) {
        const key = decodeURIComponent(mediaMatch[1]);
        const item = await env.DB.prepare("SELECT g.* FROM photos p JOIN galleries g ON g.id=p.gallery_id WHERE p.storage_key=? AND p.deleted_at IS NULL").bind(key).first();
        if (!item || !item.published || !(await hasGalleryAccess(request, item))) return new Response("Not found", { status: 404 });
        const object = await env.BUCKET.get(key);
        if (!object) return new Response("Not found", { status: 404 });
        const headers = { "content-type": object.httpMetadata?.contentType || "application/octet-stream", "cache-control": "private, max-age=3600" };
        if (url.searchParams.get("download") === "1") headers["content-disposition"] = `attachment; filename="${String(key.split("/").pop() || "fotografia.jpg").replace(/"/g, "")}"`;
        return new Response(object.body, { headers });
      }

      const thumbnailMatch = path.match(/^\/thumbnail\/([^/]+)$/);
      if (thumbnailMatch) {
        const photo = await env.DB.prepare("SELECT p.thumbnail_key,p.storage_key,p.mime_type,g.* FROM photos p JOIN galleries g ON g.id=p.gallery_id WHERE p.id=? AND p.deleted_at IS NULL")
          .bind(thumbnailMatch[1]).first();
        if (!photo || !photo.published || !(await hasGalleryAccess(request, photo))) return new Response("Not found", { status: 404 });
        const object = await env.BUCKET.get(photo.thumbnail_key || photo.storage_key);
        if (!object) return new Response("Not found", { status: 404 });
        return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType || photo.mime_type || "image/jpeg", "cache-control": photo.password_hash ? "private, max-age=300" : "public, max-age=86400" } });
      }

      const introMediaMatch = path.match(/^\/intro-media\/([^/]+)$/);
      if (introMediaMatch) {
        const photo = await env.DB.prepare("SELECT p.*,g.published,g.password_hash,g.slug FROM intro_photos p JOIN galleries g ON g.id=p.gallery_id WHERE p.id=? AND p.deleted_at IS NULL")
          .bind(introMediaMatch[1]).first();
        if (!photo || !photo.published || !(await hasGalleryAccess(request, photo))) return new Response("Not found", { status: 404 });
        const object = await env.BUCKET.get(photo.storage_key);
        if (!object) return new Response("Not found", { status: 404 });
        return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType || photo.mime_type || "application/octet-stream", "cache-control": photo.password_hash ? "private, max-age=300" : "public, max-age=3600" } });
      }

      const introVideoMatch = path.match(/^\/g\/([a-z0-9-]+)\/intro-video$/);
      if (introVideoMatch) {
        const gallery = await env.DB.prepare("SELECT * FROM galleries WHERE slug=?").bind(introVideoMatch[1]).first();
        if (!gallery || !gallery.published || !gallery.intro_video_key || !(await hasGalleryAccess(request, gallery))) {
          return new Response("Not found", { status: 404 });
        }
        const object = await env.BUCKET.get(gallery.intro_video_key);
        if (!object) return new Response("Not found", { status: 404 });
        return new Response(object.body, { headers: {
          "content-type": object.httpMetadata?.contentType || "video/mp4",
          "cache-control": gallery.password_hash ? "private, max-age=300" : "public, max-age=3600",
          "accept-ranges": "bytes",
        } });
      }

      const galleryZipMatch = path.match(/^\/g\/([a-z0-9-]+)\/photos\.zip$/);
      if (galleryZipMatch) {
        const item = await readGallery(env, galleryZipMatch[1], false);
        if (!item || !item.download_enabled || !item.photos.length || !(await hasGalleryAccess(request, item))) {
          return new Response("Download non disponibile", { status: 404 });
        }
        return polaroidZipResponse(env, item.photos, `${item.slug}-fotografie`);
      }

      const polaroidMediaMatch = path.match(/^\/polaroid-media\/([^/]+)$/);
      if (polaroidMediaMatch) {
        const photo = await env.DB.prepare("SELECT p.*,g.published,g.polaroid_expires_at FROM polaroid_photos p JOIN galleries g ON g.id=p.gallery_id WHERE p.id=? AND p.deleted_at IS NULL")
          .bind(polaroidMediaMatch[1]).first();
        if (!photo || !photo.published || (photo.polaroid_expires_at && photo.polaroid_expires_at < new Date().toISOString().slice(0, 10))) {
          return new Response("Not found", { status: 404 });
        }
        const object = await env.BUCKET.get(photo.storage_key);
        if (!object) return new Response("Not found", { status: 404 });
        const headers = { "content-type": object.httpMetadata?.contentType || photo.mime_type || "application/octet-stream", "cache-control": "public, max-age=3600" };
        if (url.searchParams.get("download") === "1") headers["content-disposition"] = `attachment; filename="${String(photo.filename).replace(/"/g, "")}"`;
        return new Response(object.body, { headers });
      }

      const polaroidZipMatch = path.match(/^\/g\/([a-z0-9-]+)\/polaroids\.zip$/);
      if (polaroidZipMatch) {
        const item = await readGallery(env, polaroidZipMatch[1], false);
        if (!item || !item.polaroids.length || (item.polaroid_expires_at && item.polaroid_expires_at < new Date().toISOString().slice(0, 10))) {
          return new Response("Angolo Polaroid non disponibile", { status: 404 });
        }
        return polaroidZipResponse(env, item.polaroids, `${item.slug}-polaroid`);
      }

      const polaroidPageMatch = path.match(/^\/g\/([a-z0-9-]+)\/polaroids$/);
      if (polaroidPageMatch) {
        const item = await readGallery(env, polaroidPageMatch[1], false);
        const settings = await env.DB.prepare("SELECT * FROM site_settings WHERE id='default'").first();
        if (!item || !item.polaroids.length || (item.polaroid_expires_at && item.polaroid_expires_at < new Date().toISOString().slice(0, 10))) {
          return new Response("Angolo Polaroid non disponibile", { status: 404 });
        }
        return new Response(polaroidPage(item, settings), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
      }

      const galleryMatch = path.match(/^\/g\/([a-z0-9-]+)(?:\/view-night)?$/);
      if (galleryMatch) {
        let item = null;
        let settings = null;
        try {
          item = await readGallery(env, galleryMatch[1], false);
          settings = await env.DB.prepare("SELECT * FROM site_settings WHERE id='default'").first();
        } catch {}
        if (!item && galleryMatch[1] === demoGallery.slug) item = demoGallery;
        if (!item) return new Response("Galleria non disponibile", { status: 404 });
        if (!(await hasGalleryAccess(request, item))) return new Response(accessPage(item), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        return new Response(publicPage(item, settings), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": item.password_hash ? "private, no-store" : "public, max-age=60" } });
      }
      return new Response("Not found", { status: 404 });
    } catch (error) {
      if (error instanceof Response) return error;
      return responseJson({ error: error?.message || "Errore interno" }, 500);
    }
  },
};
