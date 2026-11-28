const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type"
  }
});

const GH_API = "https://api.github.com";
const ADMIN_UID = "nHt7rTYiHpVdnrLanGAQPKbKAv03";
const REPO = "Shuuur1222/VassKa-updates";
const MAX_APK_SIZE = 90 * 1024 * 1024;

async function github(path, token, options = {}) {
  const response = await fetch(GH_API + path, {
    ...options,
    headers: {
      "Accept": "application/vnd.github+json",
      "Authorization": "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch (_) { data = { message: raw }; }
  if (!response.ok) throw new Error(data.message || ("GitHub API: " + response.status));
  return data;
}

async function verifyFirebaseUser(idToken, apiKey) {
  const response = await fetch(
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(apiKey),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken })
    }
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.users || !data.users[0]) {
    throw new Error("Firebase-сессия недействительна. Войди в VassKa заново.");
  }
  return data.users[0].localId;
}

async function databaseRequest(path, idToken, databaseURL, method = "GET", body) {
  const base = (databaseURL || "").replace(/\\/$/, "");
  const url = base + path + ".json?auth=" + encodeURIComponent(idToken);
  const response = await fetch(url, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error("Firebase Database отклонила запрос (" + response.status + "). Проверь Rules для app_updates/current.");
  }
  return data;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return json({ ok: true });
    if (request.method !== "POST") return json({ error: "Используй POST." }, 405);

    try {
      if (!env.GITHUB_TOKEN || !env.FIREBASE_API_KEY || !env.FIREBASE_DATABASE_URL) {
        throw new Error("Worker не настроен: проверь Secrets и Variables.");
      }

      const authHeader = request.headers.get("Authorization") || "";
      const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      if (!idToken) return json({ error: "Нет Firebase ID token." }, 401);

      const uid = await verifyFirebaseUser(idToken, env.FIREBASE_API_KEY);
      if (uid !== ADMIN_UID) return json({ error: "Недостаточно прав." }, 403);

      const form = await request.formData();
      const version = String(form.get("version") || "").trim();
      const notes = String(form.get("notes") || "").trim();
      const file = form.get("apk");

      if (!/^\\d+\\.\\d+\\.\\d+([+-][0-9A-Za-z.-]+)?$/.test(version)) {
        return json({ error: "Неверный формат версии. Используй 1.2.3." }, 400);
      }
      if (!file || typeof file.arrayBuffer !== "function" || !/\\.apk$/i.test(file.name || "")) {
        return json({ error: "Не найден APK-файл." }, 400);
      }
      if (file.size > MAX_APK_SIZE) {
        return json({ error: "APK больше 90 МБ. Бесплатный Worker имеет ограничение на размер запроса." }, 413);
      }

      const previous = await databaseRequest("/app_updates/current", idToken, env.FIREBASE_DATABASE_URL);
      const tagName = "v" + version;
      let release = null;

      try {
        release = await github("/repos/" + REPO + "/releases", env.GITHUB_TOKEN, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            tag_name: tagName,
            name: "VassKa " + version,
            body: notes || "Обновление VassKa " + version,
            draft: false,
            prerelease: false,
            target_commitish: "main"
          })
        });

        const uploadUrl = release.upload_url.replace(/\\{.*$/, "") +
          "?name=" + encodeURIComponent(file.name);
        const bytes = await file.arrayBuffer();
        const asset = await fetch(uploadUrl, {
          method: "POST",
          headers: {
            "Accept": "application/vnd.github+json",
            "Authorization": "Bearer " + env.GITHUB_TOKEN,
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/vnd.android.package-archive"
          },
          body: bytes
        }).then(async response => {
          const raw = await response.text();
          let data = {};
          try { data = raw ? JSON.parse(raw) : {}; } catch (_) { data = { message: raw }; }
          if (!response.ok) throw new Error(data.message || ("Загрузка APK: " + response.status));
          return data;
        });

        if (!asset.browser_download_url) throw new Error("GitHub не вернул ссылку на APK.");

        const published = {
          version,
          notes,
          url: asset.browser_download_url,
          fileName: asset.name || file.name,
          tagName,
          releaseId: release.id,
          publishedAt: { ".sv": "timestamp" },
          publishedBy: uid
        };

        await databaseRequest("/app_updates/current", idToken, env.FIREBASE_DATABASE_URL, "PUT", published);

        let cleanupWarning = "";
        if (previous && previous.tagName && previous.tagName !== tagName) {
          try {
            const oldId = previous.releaseId;
            if (oldId && String(oldId) !== String(release.id)) {
              await github("/repos/" + REPO + "/releases/" + oldId, env.GITHUB_TOKEN, { method: "DELETE" });
            }
            await github("/repos/" + REPO + "/git/refs/tags/" + encodeURIComponent(previous.tagName), env.GITHUB_TOKEN, { method: "DELETE" });
          } catch (cleanupError) {
            cleanupWarning = " Новую версию опубликовали, но старый релиз удалить не удалось.";
          }
        }

        return json({
          ok: true,
          version,
          url: asset.browser_download_url,
          warning: cleanupWarning
        });
      } catch (error) {
        if (release && release.id) {
          try { await github("/repos/" + REPO + "/releases/" + release.id, env.GITHUB_TOKEN, { method: "DELETE" }); } catch (_) {}
          try { await github("/repos/" + REPO + "/git/refs/tags/" + encodeURIComponent(tagName), env.GITHUB_TOKEN, { method: "DELETE" }); } catch (_) {}
        }
        throw error;
      }
    } catch (error) {
      return json({ error: error.message || "Внутренняя ошибка Worker." }, 400);
    }
  }
};
